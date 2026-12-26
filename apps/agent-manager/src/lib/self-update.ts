// Self-update for agent-manager.
//
// npm is the ONLY distribution channel. The manager never fetches, checks out,
// or builds from a git remote to update itself — an earlier 'git' install mode
// did exactly that and was removed (see the update-channel note below for how
// to run an unpublished build instead).
//
// Two install modes, selected by detectInstallMode() (see InstallMode):
//   - 'npm-global' — installed via `npm i -g awb-agent-manager` (the running
//                    file lives under `npm root -g`). Version-check =
//                    `npm view awb-agent-manager@<channel> version` (registry);
//                    self-update = verify the published SLSA provenance, then
//                    `npm install -g awb-agent-manager@<verified version>` and
//                    relaunch (Windows routes that through a detached
//                    install-after-exit helper to dodge the self-overwrite
//                    EBUSY/EPERM). The provenance gate is fail-closed — see
//                    parseProvenanceView() below.
//   - 'unknown'    — there is no npm on this host's PATH (packaged/vendored
//                    copy): auto-update impossible, the admin UI shows a
//                    manual-upgrade hint. UpdateChecker looks again every tick.
// Until npm has answered once the mode is not known yet and is reported as null.
// A slow npm is never 'unknown' — npm-call.ts tells missing / slow / failed apart.
//
// Update channel (AWB_AGENT_MANAGER_UPDATE_CHANNEL, default 'latest'):
//   - 'latest'      — track the published release line.
//   - any dist-tag  — e.g. 'next': track a pre-release line published by the
//                     same provenance-signed workflow.
//   - exact version — e.g. '1.6.99': pin to one published build.
//   - 'off'         — disable auto-update entirely. This is the knob for
//                     TESTING AN UNPUBLISHED BUILD without any git involvement:
//                       npm pack -w awb-agent-manager           # → .tgz
//                       npm i -g ./awb-agent-manager-<v>.tgz    # install it
//                       AWB_AGENT_MANAGER_UPDATE_CHANNEL=off    # keep it
//                     The install stays 'npm-global' (it sits under `npm root
//                     -g`), so everything except auto-update behaves normally.
//
// Update policy (AWB_AGENT_MANAGER_UPDATE_POLICY, default 'manual') decides who
// may START an install; the channel above only decides WHAT would be installed:
//   - 'manual'    — 현행 동작. 외부 트리거(`update_manager` SSE / SIGUSR1)만 개시.
//   - 'scheduled' — 유지보수 창 안에서 운영자 **승인을 요청**하고, 승인이 있어야 개시.
//   - 'auto'      — 유지보수 창 안에서 승인 없이 개시.
// 'scheduled' 의 승인 요청은 대상 버전의 발행 provenance 를 통과한 뒤에만 나간다
// (fail-closed) — 서명되지 않았거나 증명을 읽지 못한 릴리스를 운영자에게 "승인해
// 달라"고 올리는 것은 게이트를 여는 방향의 실패다.
// 창은 AWB_AGENT_MANAGER_UPDATE_WINDOW (`HH:MM-HH:MM`, 호스트 로컬)로 정하고,
// 창이 미설정이면 'scheduled'/'auto' 는 보수적으로 'manual' 과 같게 동작한다.
// `AWB_AGENT_MANAGER_UPDATE_CHANNEL=off` 는 이 셋 모두를 이기는 하드 핀이다.
// 판정 전체는 evaluateUpdatePolicyGate 한 곳에 모여 있다.
//
// Cadence:
//   - UpdateChecker (slow timer, default 5 min) refreshes the cached
//     `latest_version` / `update_available` snapshot so InstanceHeartbeat can
//     attach it to every payload without paying the network cost each tick.
//     그 tick 이 위 정책 게이트도 함께 적용한다.
//   - runSelfUpdate() (one-shot, fired by `update_manager` SSE command or
//     SIGUSR1) does the heavy lifting.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { tmpdir, uptime as osUptime } from 'node:os';
import { fileURLToPath } from 'node:url';
import { log } from './logging.js';
import {
  callNpm,
  npmFailureLine,
  npmGlobalRoot,
  runAsync,
  type NpmProblem,
  type NpmProblemKind,
  type NpmRootResult,
} from './npm-call.js';
import { detectSupervisor } from './supervisor.js';
import { AGENT_MANAGER_HOME } from './constants.js';
import { WINDOWS_TASK_NAME } from './service-install.js';
import { detectServiceSupervision, type ServiceSupervision } from './service-supervision.js';
import { isPidAlive } from './orphan-cleanup.js';
import {
  HostLockBusyError,
  acquireHostLock,
  clearHostVerify,
  defaultHostDir,
  hostLockPath,
  hostVerifyPath,
  hostVerifyPending,
  installStateDir,
  liveHostLockHolder,
  managerInstallLockName,
  readHostVerify,
  writeHostVerify,
  type HostLockHolder,
} from './host-shared.js';
import {
  clearFollowAttempts,
  evaluateSharedInstallFollow,
  readFollowAttempts,
  recordFollowAttempt,
  type FollowDecision,
} from './shared-install-follow.js';
import {
  BOOT_VERIFY_TIMEOUT_MS,
  MAX_INSTALL_ATTEMPTS,
  MAX_INTERRUPTED_BOOTS,
  bootVerifyWindowMs,
  clearBootVerificationRecord,
  hasUnexplainedBoot,
  machineRebootedSince,
  clearRefutedUpdatePin,
  readEffectiveUpdatePin,
  evaluateBootProbe,
  evaluateBootVerification,
  evaluateInstallRetryGate,
  isWithinMaintenanceWindow,
  newInstallRecord,
  parseMaintenanceWindow,
  readBootVerificationRecord,
  readUpdateApproval,
  readUpdatePin,
  updateApprovalPath,
  updatePinPath,
  withAwaitingBoot,
  withBootAttempt,
  withInstallFailure,
  withInterruptedBoot,
  withRollbackAttempt,
  withinMaintenanceWindowNow,
  writeBootVerificationRecord,
  writeUpdateApproval,
  writeUpdatePin,
  UPDATE_WINDOW_ENV,
  type BootDecisionKind,
  type BootVerificationRecord,
  type MachineBoot,
  type UpdatePinRecord,
} from './self-update-rollback.js';

// Our own npm package name — the registry spec npm-global mode reads/installs.
const MANAGER_PACKAGE_NAME = 'awb-agent-manager';
const DEFAULT_CHECK_INTERVAL_MS = 5 * 60 * 1000;
/** 주기 확인의 `npm view` 한도. 늦으면 다음 주기가 다시 부르므로 한 번만 기다린다(주기 5분보다 짧게). */
const CHECK_VIEW_LIMITS_MS = [120_000];
const BUILD_TIMEOUT_MS = 10 * 60_000;
/** 복귀 재기동이 끝내 발화하지 않을 때 프로세스를 비정상 종료시키는 상한
 *  (감독자가 다시 띄우게 한다). scheduleRollbackRestart 참고. */
const ROLLBACK_RESTART_BACKSTOP_MS = 60_000;

/** 새 진입점 프로브의 한도. 바쁜 장비는 방금 깔린 파일을 처음 읽는 데 오래 걸린다 — 한 번 늦었다고
 *  멀쩡한 빌드를 되돌리고 핀하지 않도록, 첫 한도를 넘기면 더 긴 한도로 한 번 더 띄워 본다. */
const ENTRYPOINT_PROBE_LIMITS_MS = [60_000, 180_000];

/** Env var selecting the update channel. See the file header for the values. */
export const UPDATE_CHANNEL_ENV = 'AWB_AGENT_MANAGER_UPDATE_CHANNEL';
const DEFAULT_UPDATE_CHANNEL = 'latest';
/** Sentinel channel that pins the installed build (no auto-update at all). */
export const UPDATE_CHANNEL_OFF = 'off';

/**
 * How this manager binary was installed — decides the self-update strategy.
 *   - 'npm-global' — installed via `npm i -g awb-agent-manager` (npm is
 *                    reachable, so the registry channel is usable).
 *   - 'unknown'    — npm unreachable (packaged / vendored copy): auto-update
 *                    impossible, upgrade manually.
 */
export type InstallMode = 'npm-global' | 'unknown';

/**
 * Resolve the configured update channel, sanitized.
 *
 * The result is interpolated into an `npm view` / `npm install -g` spec that
 * runs with `shell:true` on Windows, so an unvalidated value would be a command
 * -injection vector via the environment. Only npm dist-tag / version characters
 * survive; anything else falls back to the default channel.
 */
export function resolveUpdateChannel(raw?: string | null): string {
  const v = String(raw ?? process.env[UPDATE_CHANNEL_ENV] ?? '').trim();
  if (!v) return DEFAULT_UPDATE_CHANNEL;
  if (v.toLowerCase() === UPDATE_CHANNEL_OFF) return UPDATE_CHANNEL_OFF;
  // npm dist-tags and versions: start alphanumeric, then [A-Za-z0-9._-].
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) ? v : DEFAULT_UPDATE_CHANNEL;
}

/** True when the channel pins the current build (auto-update disabled). */
export function isAutoUpdateDisabled(channel: string): boolean {
  return channel === UPDATE_CHANNEL_OFF;
}

/**
 * 실패한 버전과 같은지 판정한다 — 채널은 핀과 무관하게 그대로 두고, 해석된 대상이
 * 핀의 badVersion 과 같을 때만 건너뛴다. 예전에는 채널 자체를 핀 버전으로
 * 고정했는데, 그러면 다음 정상 버전까지 막혀 호스트가 옛 버전에 갇혔다
 * (ralf 2026-10-03 — 265 실패가 266 오퍼까지 막음). 루프 방지는 그대로다:
 * 나쁜 버전으로의 자동 설치 경로는 이 판정 하나뿐이고, update_manager 는
 * 버전을 지정할 수 없어 같은 버전을 명시적으로 재시도할 수도 없다.
 * 핀 해제는 사람만 한다(파일 삭제).
 */
export function isPinnedBadVersion(pin: UpdatePinRecord | null, version: string | null): boolean {
  if (!pin?.badVersion || !version) return false;
  return version === pin.badVersion;
}

/**
 * AI agent·대시보드에 보여줄 실패 투영. 핀 사유가 있으면 그것을, 없으면 진행 중
 * 부팅 기록의 실패 사유를 쓴다. 둘 다 없으면 null — "실패 없음"과 "모름"을
 * 구분하기 위해 빈 문자열이 아니라 null 로 둔다.
 *
 * 핀은 같은 설치본을 쓰는 인스턴스들이 나누는 핀까지 본다(sharedDir, host-shared.ts).
 */
export function failureProjection(
  stateDir?: string,
  sharedDir: string | null = null,
): { failed: string | null; reason: string | null } {
  const pin = readEffectiveUpdatePin(stateDir, sharedDir);
  if (pin?.badVersion) return { failed: pin.badVersion, reason: pin.reason || null };
  const record = readBootVerificationRecord(stateDir);
  if (
    record &&
    (record.phase === 'install_failed' || record.phase === 'install_blocked' || record.phase === 'rolling_back') &&
    record.reason
  ) {
    return { failed: record.targetVersion || null, reason: record.reason };
  }
  return { failed: null, reason: null };
}

/**
 * 지금 돌고 있는 버전은 "실패한 버전" 으로 보고하지 않는다. 그 버전으로 이 프로세스가 떠 있다는
 * 사실이 "부팅하지 못한다" 를 반증한다 — 첫 하트비트 성공이 그 핀을 지우기 전(부팅 직후 한
 * 주기)에도 화면이 "(up to date) ⚠ (vX skipped)" 처럼 모순되지 않게 한다.
 */
export function runningFailureFree(
  failure: { failed: string | null; reason: string | null },
  runningVersion: string,
): { failed: string | null; reason: string | null } {
  if (!failure.failed || !/^\d+\.\d+\.\d+/.test(runningVersion)) return failure;
  // 지금 버전이거나 그보다 옛 버전의 실패는 더 이상 아무것도 막지 않는다 — 이미 그 버전을
  // 지나왔다(자동 경로는 내려가지 않는다). 남겨 두면 "(vX failed before)" 가 영원히 붙는다.
  return compareSemver(failure.failed, runningVersion) <= 0 ? { failed: null, reason: null } : failure;
}

/**
 * 같은 설치본을 쓰는 인스턴스들과 나누는 디렉터리. `hostDir` 를 직접 주면 그것, stateDir 만
 * 준 호출(테스트의 격리 주입)은 공유하지 않음, 둘 다 없으면 이 홈의 공유 디렉터리.
 */
export function resolveSharedDirs(opts: { stateDir?: string; hostDir?: string | null }): {
  hostDir: string | null;
  installDir: string | null;
} {
  const hostDir = opts.hostDir !== undefined ? opts.hostDir : opts.stateDir ? null : defaultHostDir();
  return { hostDir, installDir: hostDir ? installStateDir(hostDir) : null };
}

/** `awb-agent-manager@<channel>` — the npm spec for the active channel. */
function npmChannelSpec(channel: string): string {
  return `${MANAGER_PACKAGE_NAME}@${channel}`;
}

// ─── 갱신 개시 정책 (ticket 9408b308 — 정책 D·F) ─────────────────────────────
//
// 유지보수 창은 *언제 물어볼지*를 정하지 *언제 무인 실행할지*를 정하지 않는다.
// `scheduled` 를 "창에 들어오면 설치"로 구현하면 승인 없는 무인 재시작이 되어
// 정책 A 의 전제를 깬다 — 그래서 창 안이라는 사실만으로 개시하는 값은 `auto`
// 하나뿐이고, `scheduled` 는 승인 요청까지만 간다.

/** 갱신 개시 방식을 고르는 환경변수. 값은 UpdatePolicy 참고. */
export const UPDATE_POLICY_ENV = 'AWB_AGENT_MANAGER_UPDATE_POLICY';

/**
 * - `manual`    — 현행 동작. 외부 트리거(`update_manager` SSE / SIGUSR1)만 개시한다.
 * - `scheduled` — 예약 **승인형**. 창 안에서 승인을 *요청*하고, 운영자 승인이
 *                 있어야 개시한다. 시간이 지난다고 승격되지 않는다.
 * - `auto`      — 창 안에서 승인 없이 개시한다.
 */
export type UpdatePolicy = 'manual' | 'scheduled' | 'auto';

const KNOWN_UPDATE_POLICIES: readonly UpdatePolicy[] = ['manual', 'scheduled', 'auto'];

/**
 * 정책값을 해석한다. 미설정이거나 모르는 값이면 `manual` — 오타 하나로 호스트가
 * 무인 재시작 모드에 들어가는 것이 반대 방향의 실패보다 훨씬 나쁘다.
 */
export function resolveUpdatePolicy(raw?: string | null): UpdatePolicy {
  const v = String(raw ?? process.env[UPDATE_POLICY_ENV] ?? '').trim().toLowerCase();
  return (KNOWN_UPDATE_POLICIES as readonly string[]).includes(v) ? (v as UpdatePolicy) : 'manual';
}

/** 정책 게이트가 내리는 행동. */
export type UpdatePolicyAction =
  /** 아무것도 하지 않는다(현행 수동 동작과 동등). */
  | 'none'
  /** 운영자 승인을 요청한다 — 설치는 개시하지 않는다. */
  | 'request_approval'
  /** 설치를 개시한다. */
  | 'start';

/** 왜 그 행동인가. 로그 문구와 테스트 단언이 함께 쓰는 판정 사유. */
export type UpdatePolicyReason =
  /** 채널이 `off` — 어떤 정책보다 우선하는 하드 핀. */
  | 'channel_off'
  /** 정책이 `manual` (기본값). */
  | 'policy_manual'
  /** 올라온 새 버전이 없다. */
  | 'up_to_date'
  /** 창이 미설정/형식 오류 — `scheduled`·`auto` 를 보수적으로 `manual` 로 떨어뜨린다. */
  | 'no_window'
  /** 창 밖이다. */
  | 'outside_window'
  /** `auto` + 창 안 — 승인 없이 개시. */
  | 'auto_in_window'
  /** `scheduled` + 창 안 + 이 버전이 이미 승인됨 — 개시. */
  | 'approved'
  /** `scheduled` + 창 안 + 미승인 — 승인 요청. */
  | 'awaiting_approval';

export interface UpdatePolicyGateResult {
  action: UpdatePolicyAction;
  reason: UpdatePolicyReason;
  /** 승인을 요청/소비하는 대상 버전. 그 외 판정에서는 null. */
  approvalVersion: string | null;
  /** `Self-update:` 접두사 뒤에 붙일 한 줄. 운영 검증 스크립트가 grep 한다. */
  logLine: string;
}

/**
 * 지금 tick 에서 갱신을 개시할지 / 승인을 요청할지 / 아무것도 안 할지 판정한다.
 *
 * 부수효과 없는 동기 함수다.
 * 실제 개시 경로는 새 버전이 레지스트리에 실제로 올라온 상황에서만 도는데,
 * 그 상황을 통합 테스트로 재현할 수 없으므로 판정만 떼어 직접 단위 테스트한다.
 *
 * 우선순위는 위에서부터 고정이다:
 *   1. `channel=off`  — 운영자 하드 핀. `auto` 여도 이긴다.
 *   2. `policy=manual`— 기본값. 외부 트리거만 개시한다.
 *   3. 새 버전 없음   — 창을 따질 이유 자체가 없다.
 *   4. 창 미설정      — `scheduled`·`auto` 를 `manual` 과 동일하게 떨어뜨린다.
 *   5. 창 밖          — 아무것도 하지 않는다.
 *   6. 창 안          — `auto` 는 개시, `scheduled` 는 (승인 있으면 개시 / 없으면 요청).
 */
export function evaluateUpdatePolicyGate(input: {
  policy: UpdatePolicy;
  /** 설정된 업데이트 채널 (핀은 채널을 바꾸지 않고 실패 버전 스킵에만 쓴다). */
  channel: string;
  /** `AWB_AGENT_MANAGER_UPDATE_WINDOW` 원문. 미설정이면 null/빈 문자열. */
  windowRaw: string | null | undefined;
  now: Date;
  updateAvailable: boolean;
  latestVersion: string | null;
  /** 이 호스트에 기록된 승인 대상 버전. 미승인이면 null. */
  approvedVersion: string | null;
}): UpdatePolicyGateResult {
  const { policy, channel, windowRaw, now, updateAvailable, latestVersion, approvedVersion } = input;

  if (isAutoUpdateDisabled(channel)) {
    return {
      action: 'none',
      reason: 'channel_off',
      approvalVersion: null,
      logLine: `update policy ${policy} not initiated: ${UPDATE_CHANNEL_ENV}=${UPDATE_CHANNEL_OFF} pins this build`,
    };
  }
  if (policy === 'manual') {
    return {
      action: 'none',
      reason: 'policy_manual',
      approvalVersion: null,
      logLine: `update policy manual — not initiated (external trigger only)`,
    };
  }
  if (!updateAvailable || !latestVersion) {
    return {
      action: 'none',
      reason: 'up_to_date',
      approvalVersion: null,
      logLine: `update policy ${policy} not initiated: no newer version on the ${channel} channel`,
    };
  }

  // 창 미설정/형식 오류는 "항상 창 안"이 아니라 **보수적으로 미개시**다. 재시도
  // 게이트(evaluateInstallRetryGate)의 창 없음 기본값이 정반대인 것은 의도적이다
  // — 그쪽은 "이미 승인·개시된 설치를 계속 끝낼지"를 정하므로 막는 쪽이 나쁘고,
  // 여기는 "개시할지"를 정하므로 여는 쪽이 나쁘다.
  const window = parseMaintenanceWindow(windowRaw);
  if (!window) {
    return {
      action: 'none',
      reason: 'no_window',
      approvalVersion: null,
      logLine:
        `update policy ${policy} not initiated: ${UPDATE_WINDOW_ENV} is unset or malformed — ` +
        `behaving as manual (target v${latestVersion})`,
    };
  }
  if (!isWithinMaintenanceWindow(now, window)) {
    return {
      action: 'none',
      reason: 'outside_window',
      approvalVersion: null,
      logLine: `update policy ${policy} outside the maintenance window — nothing initiated (target v${latestVersion})`,
    };
  }

  if (policy === 'auto') {
    return {
      action: 'start',
      reason: 'auto_in_window',
      approvalVersion: null,
      logLine: `update policy auto in the maintenance window — initiating update to v${latestVersion}`,
    };
  }

  // policy === 'scheduled': 창은 "물어볼 시각"일 뿐이다.
  if (approvedVersion && approvedVersion === latestVersion) {
    return {
      action: 'start',
      reason: 'approved',
      approvalVersion: latestVersion,
      logLine: `update policy scheduled — v${latestVersion} approved by an operator, initiating update`,
    };
  }
  return {
    action: 'request_approval',
    reason: 'awaiting_approval',
    approvalVersion: latestVersion,
    logLine:
      `update policy scheduled — requesting operator approval for v${latestVersion}; ` +
      `nothing is installed until it is approved` +
      (approvedVersion ? ` (previous approval was for v${approvedVersion} — superseded)` : ''),
  };
}

export interface UpdateStatus {
  /** 실행 중인 매니저 버전 — 부팅 때 잡은 값(getRunningVersion). */
  current_version: string;
  /** 지금 디스크에 설치된 빌드 버전(dist/package.json). 실행 중 버전과 다를 수 있다. */
  installed_version: string;
  /** installed_version !== current_version — 디스크는 갈렸는데 프로세스가 옛 코드를 돈다.
   *  update_manager / SIGUSR2 로 재기동해야 반영된다. */
  restart_required: boolean;
  /** Latest version published on the active channel, or null when we couldn't
   *  read it (network error / auto-update off / first tick hasn't run yet). */
  latest_version: string | null;
  /** True when latest_version > current_version (semver-aware). False when
   *  equal or current is ahead (locally-packed build). */
  update_available: boolean;
  /** How this manager was installed — the self-update strategy selector.
   *  'npm-global' checks the npm registry and can auto-update via `npm i -g`;
   *  'unknown' (no npm on this host) can only be upgraded manually; null until
   *  npm has answered once — last_error then says what it is waiting for. */
  install_mode: InstallMode | null;
  /** Active npm update channel: 'latest', a dist-tag, an exact version, or
   *  'off' when the operator pinned this build (see UPDATE_CHANNEL_ENV). */
  update_channel: string;
  /** ISO-8601 timestamp of the last successful remote check; null until the
   *  first check completes. */
  last_checked_at: string | null;
  /** Last error message from the checker, or null when last check succeeded.
   *  Surfaced to operators so a silently-failing fetch is debuggable from the
   *  admin dashboard. */
  last_error: string | null;
  /** ticket 9408b308 — `scheduled` 정책이 운영자 승인을 기다리고 있는 대상
   *  버전. 승인 대기 중이 아니면 null. 하트비트가 이 값을 서버로 날라
   *  관리자가 대시보드를 열지 않아도 요청이 감사 기록으로 남게 한다. */
  update_approval_pending_version: string | null;
  /**
   * 자동 재설치를 막고 있는 실패 버전 — 핀의 badVersion 과 레지스트리 latest 가
   * 같을 때만 값이 있다. 다르면(새 버전이 올라오면) null 로 돌아가 오퍼가 흐른다.
   * AI agent·대시보드가 "왜 업데이트가 안 뜨나"를 이 값과 사유로 안다.
   */
  update_skipped_version: string | null;
  /** update_skipped_version 에 든 버전이 실패한 버전 — 핀·부팅 기록의 target. */
  update_failed_version: string | null;
  /** update_failed_version 이 실패한 사유 — 핀 reason, 없으면 부팅 기록 reason. */
  update_failure_reason: string | null;
}

/**
 * 기계용 결과 코드 — ack 의 `code` 로 실려 화면이 이유와 할 일을 그 언어로 보여 준다. 나머지 거절
 * 사유는 코드 없이 summary 만 보낸다(화면은 그 문장을 그대로 보인다).
 */
export type SelfUpdateCode =
  | 'npm_missing'
  | 'npm_slow'
  | 'npm_failed'
  | 'in_flight'
  | 'rolled_back'
  | 'up_to_date'
  | 'restarting';

const NPM_PROBLEM_CODE: Record<NpmProblemKind, SelfUpdateCode> = {
  missing: 'npm_missing',
  slow: 'npm_slow',
  failed: 'npm_failed',
};

export interface SelfUpdateResult {
  changed: boolean;
  summary: string;
  code?: SelfUpdateCode;
  /** true 면 `changed:false` 가 "레지스트리에 실행 중 버전보다 새 것이 없다" 는 정상
   *  결과다 — 실패도, 대기도 아니다. update_manager ack 는 이것을 ok 로 보낸다. */
  upToDate?: boolean;
  /** Set when runSelfUpdate scheduled a detached re-exec. The caller (SSE
   *  command handler / SIGUSR1 path) inspects this so it can hand the ack
   *  POST + log line a head start before the parent exits. */
  willReExec?: boolean;
  /** true when `changed:false` means "an update IS needed but is backing off
   *  after earlier install failures — UpdateChecker will retry automatically",
   *  as opposed to a genuine skip/refuse (channel off, npm missing or too slow,
   *  provenance refused, already up to date) or a real failure. Callers that
   *  otherwise treat `changed:false` as an error (e.g. the SSE update_manager
   *  ack) should NOT do so when this is true — the update is simply pending.
   *  Running work never defers an update: it is saved and resumed after the
   *  restart instead (restart-resume.ts). */
  deferred?: boolean;
}

export interface SelfUpdateOpts {
  log?: (msg: string) => void;
  /** Skip the actual re-exec — useful for tests / dry runs. */
  noReExec?: boolean;
  /** 부팅 검증 상태 / 복귀 핀 파일을 둘 디렉터리. 생략하면 매니저 홈
   *  (`$AWB_AGENT_MANAGER_HOME`). 테스트가 tmp 디렉터리로 격리하기 위한 주입점.  */
  stateDir?: string;
  /**
   * 같은 설치본을 쓰는 다른 매니저와 나누는 디렉터리(host-shared.ts). null 이면 나누지 않는다.
   * 생략하면: stateDir 를 주입한 호출(테스트 격리)은 null, 아니면 이 홈의 공유 디렉터리.
   */
  hostDir?: string | null;
  /**
   * 지금이 유지보수 창 안인지 (ticket 23753dc7 — 정책 G 의 설치 실패 재시도
   * 게이트 입력). 생략하면 `AWB_AGENT_MANAGER_UPDATE_WINDOW` 를 읽어 판정한다
   * (미설정이면 항상 창 안 = 현행 동작). 테스트가 벽시계에 의존하지 않도록 값을
   * 직접 넘길 수 있게 열어 둔다.
   */
  withinWindow?: boolean;
  /**
   * 이 호출이 **운영자의 명시적 개시 지시**임을 표시한다 (ticket 9408b308 —
   * 정책 D 의 `scheduled` 승인). 값은 감사용 경로 이름(`update_manager`,
   * `sigusr1`).
   *
   * 이 값이 있으면 provenance 를 통과한 대상 버전이 이 호스트의 승인 기록으로
   * 남는다. 그래야 그 설치가 (세션 드레인 등으로) 지금 끝나지 못해도 다음 창의
   * tick 이 **다시 묻지 않고** 이어서 개시할 수 있다. 승인은 그 버전에만
   * 유효하므로, 더 새 버전이 올라오면 기록이 저절로 무효가 된다(완료 기준 6).
   *
   * 정책이 `manual` 인 호스트에서는 이 기록을 읽는 곳이 없어 무해하다.
   */
  approvalSource?: string;
  /**
   * 이 설치를 **이 정확한 버전**으로 고정한다 (ticket 9408b308 — 승인 단위가
   * (호스트 × 대상 버전)이라는 계약을 구조로 지키기 위한 것).
   *
   * 정책 경로가 "승인된 버전이라서" 개시할 때 넘긴다. 이걸 넘기지 않으면 설치는
   * 채널(`latest` 등)을 **다시** 해석하는데, 승인 판정과 설치 사이에 dist-tag 가
   * 움직이면 승인한 적 없는 버전이 설치된다 — 승인을 버전에 묶은 의미가 사라진다.
   *
   * 복귀 핀(rollback pin)은 이보다 우선한다: 자동 복구가 건 안전 핀이 운영자의
   * 승인보다 세다(같은 이유로 `off` 는 이 둘 모두보다 앞에서 끊는다).
   */
  pinnedTargetVersion?: string;
  /**
   * 설치 / provenance / 재기동 / 진입점 프로브를 주입 가능한 포트로 뺀 것
   * (리뷰 지적 3). 복귀 경로는 실제 npm 레지스트리와 프로세스 종료를 요구해
   * 통합 테스트로 분기를 태울 수 없다. 프로덕션 호출부는 아무것도 넘기지
   * 않으며, 그때 각 포트는 아래 실제 구현으로 해석된다.
   */
  ports?: SelfUpdatePorts;
}

/** 새로 설치된 진입점을 실제로 실행해 본 결과. */
export interface EntrypointProbeResult {
  ok: boolean;
  /** 진입점이 스스로 보고한 버전(`--version` 출력). 실패면 null. */
  reportedVersion: string | null;
  detail: string;
}

export interface SelfUpdatePorts {
  /** `npm install -g --ignore-scripts <spec>` */
  install?: (spec: string) => Promise<{ ok: boolean; detail: string }>;
  /** 레지스트리 provenance 판정 */
  verifyProvenance?: (channel: string) => Promise<ProvenanceVerdict>;
  /** 재기동 예약 */
  restart?: () => void;
  /** 새로 설치된 진입점이 실제로 뜨는지 확인 */
  probe?: (input: { expectVersion: string; entrypoint?: string | null }) => Promise<EntrypointProbeResult>;
  /** npm 의 전역 설치 폴더 — 답이 없으면 그 이유. */
  npmRoot?: () => Promise<NpmRootResult>;
  /** 디스크 설치본 버전 리더 — 테스트에서 실행본과 다른 값을 주입한다. */
  installedVersion?: () => string;
  /** 이 장비의 현재 부팅(boot id·부팅 시각) — 테스트에서 장비 재부팅을 주입한다. */
  machineBoot?: () => MachineBoot;
}

/**
 * Pure install-mode classifier — separated from the detectors so it can be
 * unit-tested without spawning `npm`. See InstallMode for the meaning of each
 * result.
 *   - npm answered → 'npm-global' (the registry channel is usable)
 *   - no npm here  → 'unknown'    (manual upgrade only)
 *
 * Reachable npm is the whole test, deliberately — it is NOT narrowed to
 * "the running file sits under `npm root -g`". A locally-packed tarball
 * installed to a custom prefix is still moved by `npm i -g`, so it belongs on
 * the same path.
 */
export function classifyInstallMode(npmGlobalRoot: string | null): InstallMode {
  return npmGlobalRoot ? 'npm-global' : 'unknown';
}

/** null = npm 은 있는데 답하지 못했다(늦음·오류) — 아직 판정이 아니다. */
function installModeOf(npm: NpmRootResult): InstallMode | null {
  if (npm.problem && npm.problem.kind !== 'missing') return null;
  return classifyInstallMode(npm.root);
}

/** npm 을 기다리는 동안의 안내를 자체 업데이트 로그 접두사로 남긴다. */
function npmLog(out: (msg: string) => void): (msg: string) => void {
  return (msg) => out(`Self-update: ${msg}`);
}

/**
 * 실행 중인 코드의 버전 — main.ts 가 부팅 시 한 번 잡아 넘긴다.
 *
 * `readBundledVersion()`(dist/package.json)은 **디스크의 설치본** 버전이다. 프로세스가
 * 떠 있는 동안 누군가 `npm i -g` 로 설치본을 갈아끼우면 둘이 갈라진다 — 그때 디스크
 * 값을 "현재 버전" 으로 읽으면 자체 업데이트가 "이미 최신" 이라며 재기동을 건너뛰고,
 * 하트비트는 부팅 버전을 보고해 화면에는 계속 업데이트 가능으로 남는다(rolf 에서 실제로
 * 그랬다). 그래서 "현재" 는 언제나 부팅 때 잡은 값이고, 디스크 값은 별도 개념
 * (installed_version / restart_required)으로 다룬다.
 */
let runningVersionOverride: string | null = null;

export function setRunningVersion(version: string | null | undefined): void {
  runningVersionOverride = version && /^\d+\.\d+\.\d+/.test(version) ? version : null;
}

/** 부팅 시 잡은 실행 버전. main.ts 가 아직 안 넘겼으면(테스트/dev) 디스크 값으로 대신한다. */
export function getRunningVersion(): string {
  return runningVersionOverride ?? (readBundledVersion() || '0.0.0');
}

/** 지금 디스크에 설치된 빌드의 버전 — 실행 중 버전과 다를 수 있다. */
export function readInstalledVersion(): string {
  return readBundledVersion() || '0.0.0';
}

export function restartRequiredFor(running: string, installed: string): boolean {
  if (!/^\d+\.\d+\.\d+/.test(running) || !/^\d+\.\d+\.\d+/.test(installed)) return false;
  // 0.0.0 은 "읽지 못했다" 다(readInstalledVersion 의 대체값) — npm 이 패키지를 갈아끼우는 동안
  // dist/package.json 이 잠깐 없다. PC.VX 실측: 다른 매니저의 설치 도중
  // "installed build v0.0.0 on disk differs from running v1.6.336" 이 찍혔다.
  if (installed === '0.0.0') return false;
  return compareSemver(installed, running) !== 0;
}

/**
 * Read the manager's own running version from a build-time snapshot of
 * package.json baked into dist/ during `npm run build`.
 *
 * Priority:
 *   1. `dist/package.json`  — copied by the build script, frozen at build
 *      time, so it always describes the code actually loaded into this
 *      process rather than whatever the working tree currently holds.
 *   2. `../../package.json` — fallback for dev mode (`tsx watch src/…`)
 *      where dist/ doesn't exist yet; in that case the working tree IS the
 *      running code, so reading the live file is correct.
 *   3. `'0.0.0'`           — last-resort so callers never crash.
 */
export function readBundledVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // When running from dist/lib/self-update.js, ../package.json is
    // dist/package.json (build-time snapshot).
    const distPkg = resolve(here, '..', 'package.json');
    if (existsSync(distPkg)) {
      const pkg = JSON.parse(readFileSync(distPkg, 'utf8'));
      if (typeof pkg?.version === 'string') return pkg.version;
    }
    // Fallback: ../../package.json (working-tree root, used in dev mode).
    const rootPkg = resolve(here, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(rootPkg, 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Compare two semver-ish strings. Returns -1, 0, 1 for a<b, a==b, a>b.
 * Tolerates any prerelease / build suffix by stripping it (we only care
 * about the numeric core).
 */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string): number[] => {
    const core = v.split(/[-+]/, 1)[0];
    const parts = core.split('.').map((p) => parseInt(p, 10));
    while (parts.length < 3) parts.push(0);
    return parts.map((n) => (Number.isFinite(n) ? n : 0));
  };
  const aa = parse(a);
  const bb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (aa[i] !== bb[i]) return aa[i] < bb[i] ? -1 : 1;
  }
  return 0;
}

export { useShellFor } from './npm-call.js';

/**
 * Periodically refresh the remote version cache so the heartbeat can
 * advertise an up-to-date `latest_version` without paying the round-trip
 * cost on every 30s tick.
 */
export class UpdateChecker {
  #status: UpdateStatus;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #intervalMs: number;
  /** 도는 중인 확인. 바쁜 장비에서는 확인 한 번이 주기보다 길어질 수 있어 겹치지 않게 나눠 쓴다. */
  #tickInFlight: Promise<void> | null = null;
  #npmRoot: () => Promise<NpmRootResult>;
  /** 직전에 로그로 남긴 npm 문제 — 같은 문제를 주기마다 다시 찍지 않는다. */
  #loggedNpmProblem: string | null = null;
  #log: (msg: string) => void;
  /** ticket 9408b308 — 갱신 개시 정책과 유지보수 창. 생성 시점에 한 번 고정한다
   *  (채널과 같은 수명): 호스트 로컬 설정이라 프로세스 중간에 바뀔 일이 없고,
   *  tick 마다 env 를 다시 읽으면 판정 근거가 tick 사이에 흔들릴 수 있다. */
  #policy: UpdatePolicy;
  #windowRaw: string | null;
  /** 승인 기록/핀을 읽을 디렉터리. 생략하면 매니저 홈. 테스트 격리용. */
  #stateDir: string | undefined;
  /** 같은 설치본을 쓰는 인스턴스들과 나누는 설치본 상태 디렉터리(핀·검증 표시). 공유 꺼짐이면 null. */
  #hostDir: string | null;
  #installDir: string | null;
  /** 다른 매니저가 올린 빌드로 따라가기(shared-install-follow.ts). */
  #followTimer: NodeJS.Timeout | null = null;
  #followIntervalMs: number;
  #followSeen: { version: string; atMs: number } | null = null;
  #lastFollowLogLine: string | null = null;
  #followRunning = false;
  #restartForFollow: () => Promise<SelfUpdateResult>;
  #probeInstalled: (expectVersion: string) => Promise<EntrypointProbeResult>;
  /** 직전에 로그로 남긴 판정 — 같은 판정을 tick 마다 반복해 찍지 않기 위한 값. */
  #lastPolicyLogLine: string | null = null;
  /** 테스트 주입용 시계. 생략하면 실제 시각. */
  #now: () => Date;
  /** 개시 경로. 프로덕션에서는 runSelfUpdate 그대로. */
  #runUpdate: (opts: SelfUpdateOpts) => Promise<SelfUpdateResult>;
  /** 레지스트리 버전 조회. 프로덕션에서는 실제 `npm view`. */
  #npmView: (channelSpec: string) => Promise<{ ok: boolean; stdout: string; stderr: string; problem?: NpmProblem | null }>;
  /** 대상 버전의 발행 provenance 판정. 프로덕션에서는 실제 레지스트리 조회. */
  #verifyProvenance: (channel: string) => Promise<ProvenanceVerdict>;

  constructor(
    opts: {
      intervalMs?: number;
      log?: (msg: string) => void;
      /** Test-only injection: drive #tick without the real detectors.
       *  Production callers pass none of these — everything below is
       *  auto-detected. `installMode` is where the checker starts from;
       *  'npm-global' skips asking npm for its folder. */
      installMode?: InstallMode;
      /** npm 의 전역 설치 폴더를 묻는 함수. 생략하면 실제 `npm root -g`. */
      npmRoot?: () => Promise<NpmRootResult>;
      updateChannel?: string;
      currentVersion?: string;
      /** 디스크 설치본 버전 리더(테스트 주입). 기본 readInstalledVersion. */
      installedVersion?: () => string;
      /** 복귀 핀 파일을 읽을 디렉터리. 생략하면 매니저 홈. 테스트 격리용. */
      stateDir?: string;
      /** 같은 설치본을 쓰는 인스턴스와 나누는 디렉터리. SelfUpdateOpts.hostDir 와 같은 규칙. */
      hostDir?: string | null;
      /** 따라가기 판정 주기. 기본 30초(하트비트 주기). */
      followIntervalMs?: number;
      /** 따라가기 재시작(테스트 주입). 기본 restartManager. */
      restartForFollow?: () => Promise<SelfUpdateResult>;
      /** 따라가기 전에 디스크의 진입점이 뜨는지 확인(테스트 주입). */
      probeInstalled?: (expectVersion: string) => Promise<EntrypointProbeResult>;
      /** ticket 9408b308 — 정책/창 주입(테스트용). 생략하면 환경변수를 읽는다. */
      updatePolicy?: string;
      updateWindow?: string;
      /** ticket 9408b308 — 창 판정에 쓰는 시계 주입(테스트용). */
      now?: () => Date;
      /** ticket 9408b308 — 정책 게이트가 개시를 결정했을 때 실제로 부를 함수.
       *  생략하면 runSelfUpdate. 테스트가 "개시했는가"를 부수효과 없이 관찰한다. */
      runUpdate?: (opts: SelfUpdateOpts) => Promise<SelfUpdateResult>;
      /** ticket 9408b308 — `npm view <spec> version` 주입점. 정책 게이트를
       *  프로덕션 tick 경로 위에서 검증하려면 네트워크 없이 "새 버전이 올라왔다"를
       *  만들 수 있어야 한다. 생략하면 실제 npm 을 부른다. */
      npmView?: (channelSpec: string) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
      /** ticket 9408b308 리뷰 P1 — 승인 요청 전 provenance 검증 주입점.
       *  runSelfUpdate 의 `ports.verifyProvenance` 와 같은 계약이다. */
      verifyProvenance?: (channel: string) => Promise<ProvenanceVerdict>;
    } = {},
  ) {
    this.#intervalMs = opts.intervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.#log = opts.log ?? log;
    this.#policy = resolveUpdatePolicy(opts.updatePolicy);
    this.#windowRaw = opts.updateWindow ?? process.env[UPDATE_WINDOW_ENV] ?? null;
    this.#stateDir = opts.stateDir;
    const shared = resolveSharedDirs({ stateDir: opts.stateDir, hostDir: opts.hostDir });
    this.#hostDir = shared.hostDir;
    this.#installDir = shared.installDir;
    this.#followIntervalMs = opts.followIntervalMs ?? 30_000;
    this.#restartForFollow = opts.restartForFollow ?? (() => restartManager({ log: this.#log }));
    this.#probeInstalled =
      opts.probeInstalled ??
      ((expectVersion) =>
        probeInstalledEntrypoint({
          expectVersion,
          // 재시작은 지금 프로세스의 진입점을 다시 띄운다 — 그 파일이 새 빌드로 뜨는지 본다.
          entrypoint: process.argv[1] || null,
        }));
    this.#now = opts.now ?? (() => new Date());
    this.#runUpdate = opts.runUpdate ?? runSelfUpdate;
    this.#verifyProvenance =
      opts.verifyProvenance ?? ((channel) => verifyNpmGlobalProvenance(this.#log, channel));
    this.#npmView =
      opts.npmView ??
      ((spec) => callNpm(['view', spec, 'version'], { limitsMs: CHECK_VIEW_LIMITS_MS }));
    this.#npmRoot = opts.npmRoot ?? (() => npmGlobalRoot({ log: npmLog(this.#log) }));
    // npm 에게는 첫 tick 이 묻는다 — 여기서 동기로 기다리면 부팅과 이벤트 루프가 함께 멈춘다.
    const install_mode = opts.installMode ?? null;
    // 채널은 설정 그대로 둔다 — 핀은 실패 버전 스킵에만 쓰고 채널을 동결하지
    // 않는다. 동결하던 시절에는 다음 정상 버전까지 막혀 호스트가 옛 버전에
    // 갇혔다(ralf 2026-10-03). 대신 tick 이 latest==badVersion 이면 available 을
    // 내리고 스킵 사유를 남겨, 되돌린 불량 버전이 다시 "업데이트 가능"으로
    // 뜨지 않게 한다(아래 #tickNpmGlobal).
    const update_channel = resolveUpdateChannel(opts.updateChannel);
    // The build-time snapshot (dist/package.json) is the running code's own
    // version — frozen at build, so it always matches what is actually loaded.
    const current_version = opts.currentVersion ?? getRunningVersion();
    this.#installedVersion = opts.installedVersion ?? readInstalledVersion;
    const installed_version = this.#installedVersion();
    // last_error is reserved for actionable failures (npm too slow, registry
    // unreachable, unparseable response, …). "no npm on this host" is signalled
    // via install_mode='unknown' + a one-line log; the UI uses that to render a
    // "manual updates only" badge instead of a misleading "check failed".
    this.#status = {
      current_version,
      installed_version,
      restart_required: restartRequiredFor(current_version, installed_version),
      latest_version: null,
      update_available: false,
      install_mode,
      update_channel,
      last_checked_at: null,
      last_error: null,
      update_approval_pending_version: null,
      update_skipped_version: null,
      update_failed_version: null,
      update_failure_reason: null,
    };
  }

  /** 디스크 설치본 버전 리더. */
  #installedVersion: () => string = readInstalledVersion;
  #restartRequiredLogged = false;

  /** Snapshot of the current cache. Heartbeat reads this on every tick. */
  status(): UpdateStatus {
    // 설치본 버전은 매번 디스크에서 다시 읽는다 — 프로세스 밖에서 `npm i -g` 가 돌면
    // 다음 하트비트가 곧바로 restart_required 를 광고해야 한다.
    let installed_version = this.#status.installed_version;
    try {
      installed_version = this.#installedVersion() || installed_version;
    } catch {
      /* 읽기 실패 — 직전 값 유지 */
    }
    const restart_required = restartRequiredFor(this.#status.current_version, installed_version);
    if (restart_required && !this.#restartRequiredLogged) {
      this.#restartRequiredLogged = true;
      this.#log(
        `Self-update: installed build v${installed_version} on disk differs from running v${this.#status.current_version} — ` +
          'restart required (update_manager from the admin UI, or SIGUSR2) before the new build is live',
      );
    } else if (!restart_required) {
      this.#restartRequiredLogged = false;
    }
    this.#status = { ...this.#status, installed_version, restart_required };
    // 실패 투영은 tick 없이도 최신으로 — 핀 삭제 같은 외부 변화를 다음 하트비트가
    // 곧바로 반영한다(체커 5분 주기를 기다리지 않는다). 스킵이 풀리면 available 도
    // 같은 기준으로 다시 계산한다.
    const failure = runningFailureFree(
      failureProjection(this.#stateDir, this.#installDir),
      this.#status.current_version,
    );
    const update_skipped_version =
      failure.failed && this.#status.latest_version === failure.failed ? failure.failed : null;
    let update_available = this.#status.update_available;
    if (!update_skipped_version && this.#status.latest_version) {
      update_available = compareSemver(this.#status.latest_version, this.#status.current_version) > 0;
    } else if (update_skipped_version) {
      update_available = false;
    }
    this.#status = {
      ...this.#status,
      update_available,
      update_skipped_version,
      update_failed_version: failure.failed,
      update_failure_reason: failure.reason,
    };
    // Defensive copy so the caller can't accidentally mutate the cache.
    return { ...this.#status };
  }

  start(): void {
    if (this.#stopped || this.#timer) return;
    // 따라가기는 npm 도달 여부·채널과 무관하게 돈다 — 디스크가 다른 매니저의 손으로 바뀌는 것은
    // 이 인스턴스의 업데이트 설정과 상관없다(off/고정 채널은 판정이 막는다).
    if (!this.#followTimer && this.#installDir) {
      this.#followTimer = setInterval(() => {
        void this.followSharedInstallNow().catch(() => undefined);
      }, this.#followIntervalMs);
      this.#followTimer.unref?.();
    }
    if (isAutoUpdateDisabled(this.#status.update_channel)) {
      this.#log(
        `UpdateChecker: ${UPDATE_CHANNEL_ENV}=${UPDATE_CHANNEL_OFF} — auto-update disabled, ` +
          `pinned to v${this.#status.current_version}`,
      );
      // ticket 9408b308 리뷰 P2: 타이머는 띄우지 않지만 판정 한 줄은 남긴다.
      // off 에서는 주기 tick 이 아예 돌지 않으므로, 이 일회성 호출이 프로덕션에서
      // `Self-update:` 판정 줄이 나오는 유일한 지점이다. 위 #tick 가드 덕분에
      // 이 호출은 레지스트리 조회도 설치도 하지 않는다.
      this.#tick().catch(() => undefined);
      return;
    }
    // Fire once immediately (best-effort), then every interval. The timer runs
    // whether or not npm answers now: a slow boot used to end the checks for
    // the whole life of the process.
    this.#tick().catch(() => undefined);
    this.#timer = setInterval(() => {
      this.#tick().catch(() => undefined);
    }, this.#intervalMs);
    this.#timer.unref?.();
    this.#log(
      `UpdateChecker started (npm-global mode: npm view ` +
        `${npmChannelSpec(this.#status.update_channel)} ` +
        `interval=${Math.round(this.#intervalMs / 1000)}s)`,
    );
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#followTimer) {
      clearInterval(this.#followTimer);
      this.#followTimer = null;
    }
  }

  /**
   * 같은 설치본을 쓰는 다른 매니저가 올리고 검증한 빌드가 디스크에 있으면 재시작해 그것을
   * 싣는다(shared-install-follow.ts). 주기 타이머가 부르고, 테스트가 직접 부른다.
   * 판정 결과를 돌려준다.
   */
  async followSharedInstallNow(): Promise<FollowDecision> {
    if (this.#stopped || this.#followRunning) return { action: 'none' };
    this.#followRunning = true;
    try {
      const s = this.status();
      const nowMs = this.#now().getTime();
      if (!s.restart_required) {
        this.#followSeen = null;
        if (this.#lastFollowLogLine) this.#lastFollowLogLine = null;
        return { action: 'none' };
      }
      if (this.#followSeen?.version !== s.installed_version) {
        this.#followSeen = { version: s.installed_version, atMs: nowMs };
      }
      const home = this.#stateDir ?? AGENT_MANAGER_HOME;
      const decision = evaluateSharedInstallFollow({
        running: s.current_version,
        installed: s.installed_version,
        channel: s.update_channel,
        channelOff: isAutoUpdateDisabled(s.update_channel),
        restartInFlight: selfUpdateInFlight,
        installLockHolder: liveHostLockHolder(this.#hostDir, managerInstallLockName()),
        verify: readHostVerify(this.#installDir),
        ownHome: home,
        pinnedBadVersion: readEffectiveUpdatePin(this.#stateDir, this.#installDir)?.badVersion || null,
        firstSeenAtMs: this.#followSeen.atMs,
        nowMs,
        attempts: readFollowAttempts(home, s.installed_version),
      });
      if (decision.action !== 'none') {
        const line = `shared install: ${decision.detail}`;
        if (line !== this.#lastFollowLogLine) {
          this.#lastFollowLogLine = line;
          this.#log(`Self-update: ${line}`);
        }
      }
      if (decision.action !== 'follow') return decision;
      const probe = await this.#probeInstalled(decision.version);
      recordFollowAttempt(home, decision.version, nowMs);
      if (!probe.ok) {
        this.#log(
          `Self-update: shared install: v${decision.version} on disk does not start (${probe.detail}) — staying on v${s.current_version}`,
        );
        return { action: 'blocked', reason: 'attempts_exhausted', detail: probe.detail };
      }
      const result = await this.#restartForFollow();
      this.#log(`Self-update: shared install: ${result.summary}`);
      return decision;
    } finally {
      this.#followRunning = false;
    }
  }

  /** Force a check now (used by SSE handler post-update to refresh the
   *  cache so the next heartbeat already shows update_available=false). */
  async checkNow(): Promise<UpdateStatus> {
    await this.#tick();
    return this.status();
  }

  #tick(): Promise<void> {
    this.#tickInFlight ??= this.#runTick().finally(() => {
      this.#tickInFlight = null;
    });
    return this.#tickInFlight;
  }

  /**
   * npm 이 답했는지 확인하고 설치 방식을 정한다. 한 번 답하면 다시 묻지 않는다. 없거나 늦으면 false 를
   * 돌려주고, 다음 tick 이 다시 묻는다.
   */
  async #ensureNpm(): Promise<boolean> {
    if (this.#status.install_mode === 'npm-global') return true;
    const npm = await this.#npmRoot();
    if (this.#stopped) return false;
    this.#status = {
      ...this.#status,
      install_mode: installModeOf(npm),
      last_error: npm.problem && npm.problem.kind !== 'missing' ? npm.problem.detail : null,
    };
    if (npm.problem) {
      if (this.#loggedNpmProblem !== npm.problem.detail) {
        this.#log(
          `UpdateChecker: ${npm.problem.detail} (checking again every ${Math.round(this.#intervalMs / 1000)}s)`,
        );
      }
      this.#loggedNpmProblem = npm.problem.detail;
      return false;
    }
    if (this.#loggedNpmProblem) {
      this.#log('UpdateChecker: npm answers now — update checks are running');
      this.#loggedNpmProblem = null;
    }
    return true;
  }

  async #runTick(): Promise<void> {
    if (this.#stopped) return;
    if (isAutoUpdateDisabled(this.#status.update_channel)) {
      // ticket 9408b308 리뷰 P2: 채널이 off 면 레지스트리 조회도 설치도 하지
      // 않는다(이 기능 도입 전과 동일). 다만 판정 **로그 한 줄**은 남긴다 —
      // 완료 기준 8 의 grep 계약은 "off 가 정책을 이겼다"는 사실도 확인할 수
      // 있어야 성립하는데, 여기서 곧바로 return 하면 evaluateUpdatePolicyGate
      // 의 channel_off 분기가 프로덕션에서 도달 불가능한 죽은 코드가 된다.
      await this.#applyUpdatePolicy();
      return;
    }
    if (!(await this.#ensureNpm())) return;
    await this.#tickNpmGlobal();
    if (this.#stopped) return;
    // ticket 9408b308: 갱신 개시 정책 판정. `manual`(기본)에서는 action='none'
    // 이라 아래 재시도 경로만 남고, 이 기능 도입 전과 동작이 같다.
    const startedByPolicy = await this.#applyUpdatePolicy();
    // Retry an install that failed earlier and is still within its retry
    // budget (hasPendingSelfUpdate) — this periodic tick is the only thing
    // that ever revisits it.
    //
    // 정책 게이트가 이미 이번 tick 에서 개시를 시도했다면 건너뛴다 — 같은 tick 에
    // 두 번 부르면 두 번째는 in-flight 뮤텍스에 걸려 무의미한 실패 로그만 남긴다.
    if (!startedByPolicy && hasPendingSelfUpdate({ stateDir: this.#stateDir })) {
      try {
        await this.#runUpdate({
          log: this.#log,
          stateDir: this.#stateDir,
        });
      } catch (err: any) {
        this.#log(`Self-update retry failed: ${err?.stack || err?.message || err}`);
      }
    }
  }

  /**
   * ticket 9408b308 — 정책·창 판정을 적용한다. 개시를 시도했으면 true.
   *
   * 판정 자체는 순수 함수(evaluateUpdatePolicyGate)가 하고 여기서는 배선만
   * 한다: 판정 로그 한 줄, 승인 대기 상태 갱신, 그리고 개시.
   */
  async #applyUpdatePolicy(): Promise<boolean> {
    const base = {
      policy: this.#policy,
      channel: this.#status.update_channel,
      windowRaw: this.#windowRaw,
      now: this.#now(),
      approvedVersion: readUpdateApproval(this.#stateDir)?.version ?? null,
    };
    let decision = evaluateUpdatePolicyGate({
      ...base,
      updateAvailable: this.#status.update_available,
      latestVersion: this.#status.latest_version,
    });

    // ticket 9408b308 리뷰 P1 — 승인 요청은 provenance 를 통과한 뒤에만 나간다.
    //
    // 티켓이 고정한 요청 시점은 "창 진입 + 실제 새 버전 + **provenance 검증
    // 통과**"다. 위 판정의 입력인 latest_version 은 `npm view <spec> version`
    // 한 줄이라 서명 여부를 전혀 모른다 — 그대로 요청을 내보내면 서명되지 않은
    // 릴리스도 운영자에게 "승인해 달라"고 감사행까지 남기게 된다.
    //
    // 개시(start)에는 이 검증을 넣지 않는다. start 는 곧바로 runSelfUpdate 로
    // 들어가고 그쪽이 이미 fail-closed 로 provenance 를 보므로, 여기서 한 번 더
    // 부르면 레지스트리 왕복만 두 배가 되고 안전성은 그대로다.
    if (decision.action === 'request_approval') {
      const target = await this.#verifiedApprovalTarget();
      if (!target) {
        // fail-closed: 검증을 통과하지 못하면 대기 신호를 세우지 않는다.
        // (사유 로그는 #verifiedApprovalTarget 이 남긴다.)
        this.#setApprovalPending(null);
        return false;
      }
      // 검증한 **그 버전**으로 판정을 다시 낸다 — 요청/승인 대상이 곧 검증한
      // 대상이어야 한다. dist-tag 가 두 조회 사이에 움직였다면 여기서 흡수된다:
      // 검증된 버전이 현재보다 낮으면 up_to_date 로, 이미 승인된 버전과 같으면
      // start 로 자연히 떨어진다.
      decision = evaluateUpdatePolicyGate({
        ...base,
        updateAvailable: compareSemver(target, this.#status.current_version) > 0,
        latestVersion: target,
      });
    }

    this.#logPolicyDecision(decision.logLine);

    // 승인 대기 신호는 요청 중일 때만 실린다. 창을 벗어나면 다시 null 이 되고,
    // 다음 창에서 같은 버전이 여전히 미승인이면 다시 표면화된다(완료 기준 5).
    this.#setApprovalPending(
      decision.action === 'request_approval' ? decision.approvalVersion : null,
    );

    if (decision.action !== 'start') return false;
    try {
      await this.#runUpdate({
        log: this.#log,
        stateDir: this.#stateDir,
        // 승인으로 개시하는 경우에만 설치를 그 버전으로 고정한다. `auto` 는
        // 애초에 승인을 보지 않으므로 채널 의미(항상 최신)를 그대로 둔다.
        ...(decision.reason === 'approved' && decision.approvalVersion
          ? { pinnedTargetVersion: decision.approvalVersion }
          : {}),
      });
    } catch (err: any) {
      this.#log(`Self-update: policy-initiated update failed: ${err?.stack || err?.message || err}`);
    }
    return true;
  }

  /**
   * 완료 기준 8: 판정 결과를 `Self-update:` 접두사로 한 줄 남긴다.
   *
   * 같은 판정이 이어지는 동안에는 한 번만 찍는다 — tick 은 기본 5분마다 도는데
   * 기본값인 `manual` 에서 매번 같은 줄을 찍으면 모든 호스트의 로그가 이 한 줄로
   * 덮인다. 판정이 바뀔 때마다 새 줄이 나오므로 각 결과는 반드시 기록된다.
   */
  #logPolicyDecision(line: string): void {
    if (line === this.#lastPolicyLogLine) return;
    this.#lastPolicyLogLine = line;
    this.#log(`Self-update: ${line}`);
  }

  /** 하트비트가 나를 대기 신호로 광고할지 갱신한다. */
  #setApprovalPending(version: string | null): void {
    if (version === this.#status.update_approval_pending_version) return;
    this.#status = { ...this.#status, update_approval_pending_version: version };
  }

  /**
   * ticket 9408b308 리뷰 P1 — 승인을 요청해도 되는 대상 버전을 판정한다.
   *
   * 반환값은 **provenance 를 통과한 정확한 버전**이며, 통과하지 못하면 null 이다
   * (fail-closed). 조회 자체가 실패한 경우도 null 이다 — 증명을 읽지 못한 릴리스를
   * "승인해 달라"고 올리는 것은 게이트를 여는 방향의 실패다.
   *
   * 대상 버전을 `npm view` 결과가 아니라 provenance 판정이 해석한 버전에서 가져오는
   * 이유: 승인 대상과 검증 대상이 같아야 승인이 의미를 갖는다.
   */
  async #verifiedApprovalTarget(): Promise<string | null> {
    let verdict: ProvenanceVerdict;
    try {
      verdict = await this.#verifyProvenance(this.#status.update_channel);
    } catch (err: any) {
      this.#logPolicyDecision(
        `update policy ${this.#policy} — approval NOT requested: provenance check threw ` +
          `(${err?.message ?? err})`,
      );
      return null;
    }
    const bypassed = provenanceGateBypassed();
    if (!verdict.ok && !bypassed) {
      this.#logPolicyDecision(
        `update policy ${this.#policy} — approval NOT requested: ${verdict.reason}`,
      );
      return null;
    }
    if (!verdict.version) {
      // 우회가 켜져 있어도 대상 버전을 못 집으면 요청할 것이 없다.
      this.#logPolicyDecision(
        `update policy ${this.#policy} — approval NOT requested: provenance did not resolve a ` +
          `target version on the ${this.#status.update_channel} channel`,
      );
      return null;
    }
    if (bypassed && !verdict.ok) {
      this.#logPolicyDecision(
        `update policy ${this.#policy} — ${PROVENANCE_BYPASS_ENV} set, requesting approval for ` +
          `v${verdict.version} despite unverified provenance`,
      );
    }
    return verdict.version;
  }

  /**
   * npm-global mode tick: read the latest published version from the npm
   * registry (`npm view awb-agent-manager@<channel> version`) and refresh the
   * cache.
   * current_version is the build-time bundled version (dist/package.json) — the
   * actually-installed build — so the semver compare is apples-to-apples.
   */
  async #tickNpmGlobal(): Promise<void> {
    try {
      const r = await this.#npmView(npmChannelSpec(this.#status.update_channel));
      if (!r.ok) {
        this.#status = {
          ...this.#status,
          last_error: r.problem?.detail ?? `npm view failed: ${npmFailureLine(r)}`,
        };
        return;
      }
      // `npm view <pkg> version` prints just the bare version (e.g. "1.6.18\n").
      const latest =
        r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
      if (!/^\d+\.\d+\.\d+/.test(latest)) {
        this.#status = {
          ...this.#status,
          last_error: `could not parse npm view output: ${latest.slice(0, 120)}`,
        };
        return;
      }
      const current = this.#status.current_version;
      const pin = readEffectiveUpdatePin(this.#stateDir, this.#installDir);
      let update_available = compareSemver(latest, current) > 0;
      // 핀의 실패 버전이 최신이면 오퍼하지 않는다 — 새 버전은 이 판정과 무관하다.
      // 지금 돌고 있는 버전은 "실패한 버전" 이 아니다(runningFailureFree).
      const update_skipped_version =
        pin?.badVersion && latest === pin.badVersion && pin.badVersion !== current ? latest : null;
      if (update_skipped_version) update_available = false;
      const failure = runningFailureFree(failureProjection(this.#stateDir, this.#installDir), current);
      this.#status = {
        ...this.#status,
        latest_version: latest,
        update_available,
        update_skipped_version,
        update_failed_version: failure.failed,
        update_failure_reason: failure.reason,
        last_checked_at: new Date().toISOString(),
        last_error: null,
      };
    } catch (err: any) {
      this.#status = { ...this.#status, last_error: err?.message ?? String(err) };
    }
  }
}

/**
 * Module-level mutex shared by every entry point that can kick off a self-update
 * (SSE `update_manager`, SIGUSR1, future direct callers). Hoisting this out of
 * `main.ts` is load-bearing: prior versions kept the flag local to
 * `runRuntime()` and only guarded SIGUSR1, so two concurrent SSE dispatches
 * (or one SSE + one SIGUSR1) would race in three places — account-root
 * `npm install`, `tsc` writing `dist/`, and the double `setTimeout(reExecManager,
 * 1500)` lockfile-takeover loop. Gating `runSelfUpdate` itself collapses all
 * those entry points onto a single in-flight bit.
 */
let selfUpdateInFlight = false;

/** Test-only escape hatch: clear the in-flight flag between unit tests. */
export function _resetSelfUpdateInFlightForTests(): void {
  selfUpdateInFlight = false;
  _pendingRestartReason = null;
}

/**
 * Run the full self-update pipeline: pull → install → build → re-exec.
 *
 * Returns once the build completes. The detached re-exec is scheduled on a
 * short timer so the caller (SSE handler / SIGUSR1 path) can finish its
 * ack POST + log line before the parent exits.
 *
 * Cross-platform: uses `npm` with shell:true on Windows (so .cmd shims
 * resolve via PATH) and bare `npm` everywhere else. No shell scripts,
 * same code path on Linux + Windows.
 *
 * Mutex: a module-level `selfUpdateInFlight` guard short-circuits concurrent
 * calls from any entry point (SSE / SIGUSR1 / direct). The contended caller
 * gets `{ changed: false, summary: 'self-update already in flight' }`; the
 * SSE dispatcher promotes this to an error ack so the operator sees the
 * contention on the admin UI rather than silently no-op'ing.
 */
export async function runSelfUpdate(opts: SelfUpdateOpts = {}): Promise<SelfUpdateResult> {
  const out = opts.log ?? log;
  if (selfUpdateInFlight) {
    const summary = 'self-update already in flight';
    out(`Self-update: ${summary}`);
    return { changed: false, summary, code: 'in_flight' };
  }
  selfUpdateInFlight = true;
  try {
    return await runSelfUpdateLocked(opts, out);
  } finally {
    // Release on every exit path EXCEPT a successful re-exec — at that point
    // the parent is on its way out (process.exit on the 250ms tail) and the
    // child has its own fresh module instance with its own flag = false. If
    // we cleared it here a quick second SSE arriving in that 1.5s grace
    // window could race the re-exec; leaving it set is the safer default.
    if (!_lastReExecScheduled) {
      selfUpdateInFlight = false;
    }
    _lastReExecScheduled = false;
  }
}

/**
 * Tracks whether the most recent runSelfUpdate scheduled a detached re-exec.
 * Used by the runSelfUpdate finally{} to decide whether to release the
 * in-flight flag — see the comment there for the rationale.
 */
let _lastReExecScheduled = false;

/**
 * Set by reExecManager (systemd branch) just before it sends SIGTERM to self.
 * Read by main.ts's shutdown handler so the final `process.exit(...)` can pick
 * the right code: 1 when we're tearing down to re-exec into the just-built
 * dist, 0 for a normal operator-driven stop.
 *
 * 이 유닛은 `Restart=on-failure`로 동작하므로 재시작 여부는 exit 코드에 달려
 * 있다: 0이 아닌 exit여야 systemd가 재기동시키고, 정상 exit(0)(예: 의도적인
 * `systemctl stop`)이면 멈춘 채로 남는다. 여기서 exit 1을 쓰는 것 자체가
 * re-exec이 실제로 재시작되게 만드는 조건이며, 동시에 exit 코드의 의미도
 * 정직하게 유지한다(1 = 비정상/재기동, 0 = 정상 정지) — 로그와 journald
 * 기록을 위해서도 그렇다.
 */
let _systemdReExecPending = false;

/** Read by main.ts's shutdown handler to pick its exit code. */
export function isSystemdReExecPending(): boolean {
  return _systemdReExecPending;
}

/**
 * Set by runNpmGlobalSelfUpdate right before it schedules the self-SIGTERM
 * that drives reExecManager / shutdownForNpmGlobalUpdate. Read by main.ts's
 * shutdown handler so a session killed by THAT SIGTERM is reported with an
 * accurate `reason=self_update_restart` instead of a guessed idle/watchdog
 * cause (ticket b831b896) — main.ts has no other way to distinguish "I'm
 * restarting myself for a version update" from a plain operator SIGTERM /
 * SIGINT or a manual `restart_manager` command, both of which route through
 * the exact same shutdown() → stop() call chain.
 */
let _pendingRestartReason: 'self_update_restart' | null = null;

/** Read by main.ts's shutdown handler — see _pendingRestartReason. */
export function pendingRestartReason(): 'self_update_restart' | null {
  return _pendingRestartReason;
}

/**
 * Runs synchronously right before a planned restart leaves this process —
 * self-update install or restart-only, `restart_manager`, SIGUSR2 — so main.ts
 * can save the work it is about to interrupt (restart-resume.ts). Called from
 * the restart path itself and not from the SIGTERM handler: on Windows a
 * self-SIGTERM ends the process without running any handler.
 */
let _plannedRestartHook: ((reason: string) => void) | null = null;

export function setPlannedRestartHook(fn: ((reason: string) => void) | null): void {
  _plannedRestartHook = fn;
}

/** Test seam — runs the hook exactly as a planned restart would. */
export function _runPlannedRestartHookForTests(out: (msg: string) => void): void {
  runPlannedRestartHook(out);
}

function runPlannedRestartHook(out: (msg: string) => void): void {
  // 부팅 확인을 기다리던 중이면 이 재시작이 의도된 것임을 먼저 남긴다 — 다음 부팅이 이 부팅을
  // 크래시로 세어 멀쩡한 빌드를 되돌리지 않게(Rolf 2026-12-26). 분리 자식 재기동은 자식을
  // 띄우기 전에 여기를 지나므로, 자식이 기록을 읽기 전에 쓰기가 끝난다.
  markArmedBootInterrupted(_pendingRestartReason ?? 'manager_restart', out);
  if (!_plannedRestartHook) return;
  try {
    _plannedRestartHook(_pendingRestartReason ?? 'manager_restart');
  } catch (err: any) {
    out(`Self-update: could not save the work this restart interrupts (restarting anyway): ${err?.message ?? err}`);
  }
}

/** 테스트 전용 탈출구: runNpmGlobalSelfUpdate() 를 통해 실제 npm-global 설치 +
 *  자가 SIGTERM 을 구동하지 않고도 pendingRestartReason() 을 검증할 수 있게
 *  한다(ticket 6abe2b79 — pendingRestartReason 자체는 b831b896 이 도입했지만
 *  이 getter 를 직접 검증하는 테스트는 없었다; main.ts 의 SubagentManager.stop()
 *  배선이 이 값에 의존하므로 여기서 커버한다). */
export function _setPendingRestartReasonForTests(reason: 'self_update_restart' | null): void {
  _pendingRestartReason = reason;
}

/**
 * True while a self-update still has work pending that UpdateChecker's
 * periodic tick should revisit (see UpdateChecker#tick): ticket 23753dc7 —
 * 설치가 실패했고 아직 재시도 상한이 남은 상태. 이 신호가 없으면 정책 G 의
 * 백오프(5분 → 15분)를 소진할 주체가 없어 "재시도한다"가 선언에 그친다. 상태
 * 파일을 읽으므로 **재기동을 넘어서도** 성립한다 — Windows 경로에서는 실패를
 * 관측한 프로세스와 재시도할 프로세스가 아예 다르다. 상한을 소진하면 phase 가
 * install_blocked 로 바뀌어 여기서 false 가 되고, 자동 시도는 그대로 멈춘다.
 *
 * Running sessions are not a reason to wait: the restart saves them and AWB
 * resumes them afterwards (restart-resume.ts).
 */
export function hasPendingSelfUpdate(opts: { stateDir?: string } = {}): boolean {
  return readBootVerificationRecord(opts.stateDir)?.phase === 'install_failed';
}

async function runSelfUpdateLocked(
  opts: SelfUpdateOpts,
  out: (msg: string) => void,
): Promise<SelfUpdateResult> {
  const rawChannel = resolveUpdateChannel();
  if (isAutoUpdateDisabled(rawChannel)) {
    const summary =
      `self-update skipped: ${UPDATE_CHANNEL_ENV}=${UPDATE_CHANNEL_OFF} pins this build ` +
      `(v${readBundledVersion()})`;
    out(`Self-update: ${summary}`);
    return { changed: false, summary };
  }
  // 복귀 핀은 채널을 동결하지 않는다 — 실패한 버전의 자동 재설치만 막는다.
  // 새 버전이 올라오면 핀과 무관하게 정상 오퍼·설치된다. 핀 해제는 사람 몫(파일 삭제).
  const pin = readEffectiveUpdatePin(opts.stateDir, resolveSharedDirs(opts).installDir);
  let channel = rawChannel;
  if (pin?.badVersion) {
    out(
      `Self-update: v${pin.badVersion} will be skipped automatically (${pin.reason || 'no reason recorded'}) — ` +
        `newer versions are unaffected; delete ${updatePinPath(opts.stateDir)} to retry it (operator only)`,
    );
  }
  if (opts.pinnedTargetVersion) {
    // ticket 9408b308: 승인된 개시는 승인된 그 버전만 설치한다. 채널을 다시
    // 해석하면 승인 판정과 설치 사이에 움직인 dist-tag 가 승인 없는 버전을
    // 밀어 넣을 수 있다. 실패 버전 차단은 아래 설치 게이트가 별도로 검사한다.
    channel = opts.pinnedTargetVersion;
    out(`Self-update: install pinned to the approved version v${opts.pinnedTargetVersion}`);
  }
  // 설치 뒤의 진입점 검사가 쓸 폴더를 설치 전에 확보한다 — 설치하고 나서 물었다가 npm 이 늦으면
  // 멀쩡한 새 빌드를 "뜨지 않는다" 로 보고 되돌리게 된다.
  const npm = await resolvePorts(opts, out).npmRoot();
  if (npm.problem) {
    const summary = `self-update skipped: ${npm.problem.detail}`;
    out(`Self-update: ${summary}`);
    return { changed: false, summary, code: NPM_PROBLEM_CODE[npm.problem.kind] };
  }
  return await runNpmGlobalSelfUpdate(opts, out, channel, managerEntrypointUnder(npm.root));
}

/**
 * Source of the detached temp helper that performs an npm-global self-update.
 *
 * It runs as its own throwaway node process from the OS temp dir, OUTSIDE the
 * package being replaced. Sequence:
 *   1. wait (bounded) for the manager pid to exit — running `npm i -g` only
 *      after the manager is gone dodges the Windows self-overwrite EBUSY/EPERM
 *      (a live node process holding files inside its own global package dir);
 *   2. take the host-shared install lock (host-shared.ts — **same file format**)
 *      so another manager on this machine that uses the same global install
 *      never runs `npm install -g` at the same time, and does not follow a
 *      half-installed build;
 *   3. `npm install -g awb-agent-manager@<verified version>`, probe the new
 *      entrypoint, roll back + pin on failure (the pin carries `badVersion` and
 *      is written to this manager's home AND the shared install state);
 *   4. release the lock and relaunch the manager — through its scheduled task
 *      when it has one (so the new process is supervised), otherwise as a
 *      detached `node <main.js> … --force`. The relaunch happens regardless of
 *      the install outcome, so the operator is never left with no manager;
 *   5. delete itself.
 *
 * Kept dependency-free (node builtins only) and free of backticks / `${…}` so
 * it embeds cleanly in this template literal. argv:
 *   [node, self, managerPid, npmSpec, expectVersion, previousSpec, pinPath,
 *    sharedPinPath, lockPath, verifyPath, relaunchJson, nodePath, managerScript,
 *    ...restartArgs]
 * An empty npmSpec means "relaunch only": wait for the manager to exit, then
 * relaunch it through its service (used by restarts of a service-supervised
 * manager — the service's own instance cannot be re-run while it is alive).
 */
const NPM_GLOBAL_UPDATER_SOURCE = `// Auto-generated by awb-agent-manager self-update (npm-global mode). Safe to delete.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [, selfPath, managerPidStr, npmSpec, expectVersion, previousSpec, pinPath, sharedPinPath, lockPath, verifyPath, relaunchJson, nodePath, managerScript, ...restartArgs] = process.argv;
const managerPid = Number.parseInt(managerPidStr, 10);
const isWin = process.platform === 'win32';

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}
function managerAlive() { return pidAlive(managerPid); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function npmInstall(spec) {
  const r = spawnSync('npm', ['install', '-g', '--ignore-scripts', spec], {
    stdio: 'ignore', shell: isWin, windowsHide: true,
  });
  return r.status === 0 && !r.error;
}
function globalRoot() {
  const r = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: isWin, windowsHide: true });
  return r.status === 0 ? String(r.stdout || '').trim() : '';
}
function removeQuietly(p) { if (!p) return; try { unlinkSync(p); } catch { /* gone */ } }
function writeJson(p, value) {
  if (!p) return;
  try { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(value, null, 2) + '\\n', 'utf8'); } catch { /* best effort */ }
}
// host-shared.ts 의 잠금과 같은 형식 — 'wx' 로 만든 쪽이 쥔다. 쥔 pid 가 죽었거나 30분을
// 넘겼으면 낡은 잠금이다. 15분 안에 못 쥐면 설치를 건너뛰고(다른 매니저가 설치 중) 이전
// 빌드를 다시 띄운다 — 다음 부팅이 설치 실패로 센다.
async function acquireLock(p) {
  if (!p) return function () {};
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* exists */ }
  const deadline = Date.now() + 15 * 60000;
  for (;;) {
    try {
      writeFileSync(p, JSON.stringify({ pid: process.pid, purpose: 'manager-install (updater helper)', home: process.env.AWB_AGENT_MANAGER_HOME || '', at_ms: Date.now() }), { encoding: 'utf8', flag: 'wx' });
      return function () {
        try { const cur = JSON.parse(readFileSync(p, 'utf8')); if (cur && cur.pid === process.pid) unlinkSync(p); } catch { /* gone */ }
      };
    } catch (e) {
      if (!e || (e.code !== 'EEXIST' && e.code !== 'EPERM')) return null;
    }
    let holder = null;
    try { holder = JSON.parse(readFileSync(p, 'utf8')); } catch { holder = null; }
    // 매니저가 종료 직전에 이 헬퍼 이름으로 잡아 둔 잠금이다 — 이미 쥔 것이다.
    if (holder && Number(holder.pid) === process.pid) {
      return function () {
        try { const cur = JSON.parse(readFileSync(p, 'utf8')); if (cur && cur.pid === process.pid) unlinkSync(p); } catch { /* gone */ }
      };
    }
    let stale;
    if (holder && Number.isFinite(Number(holder.pid))) {
      stale = !pidAlive(Number(holder.pid)) || Date.now() - Number(holder.at_ms) > 30 * 60000;
    } else {
      try { stale = Date.now() - statSync(p).mtimeMs > 10000; } catch { stale = true; }
    }
    if (stale) { removeQuietly(p); continue; }
    if (Date.now() >= deadline) return null;
    await sleep(1000);
  }
}
// previousSpec 은 부모가 provenance 를 이미 검증한 정확한 버전만 온다(검증 실패
// 시 빈 문자열). 헬퍼는 부모가 죽은 뒤에 돌아 레지스트리 판정을 스스로 할 수
// 없으므로, 이 계약을 깨고 임의 spec 을 넘기면 정책 E 게이트가 우회된다.
// 새로 설치된 진입점을 실제로 띄워 본다. --version 은 런타임을 시작하지 않지만
// 정적 import 그래프는 전부 로드하므로, 구문 오류/누락 모듈/최상위 import 예외로
// 죽는 빌드가 여기서 드러난다. 부모는 이미 종료했으므로 Windows 에서 이 판정을
// 내릴 수 있는 곳은 (교체 대상 패키지 밖에 있는) 이 헬퍼뿐이다.
function entrypointStarts(entry, want) {
  if (!entry) return false;
  const start = function (limit) {
    return spawnSync(nodePath, [entry, '--version'], { encoding: 'utf8', windowsHide: true, timeout: limit });
  };
  // 바쁜 장비에서 한 번 늦었다고 멀쩡한 빌드를 되돌리지 않는다 — 늦었으면 더 길게 한 번 더 본다.
  let r = start(60000);
  if (r.error && r.error.code === 'ETIMEDOUT') r = start(180000);
  if (r.status !== 0 || r.error) return false;
  const reported = String(r.stdout || '').split('\\n').map(function (x) { return x.trim(); }).filter(Boolean).pop();
  return !want || reported === want;
}

(async () => {
  // 1. Wait (bounded) for the manager to exit and release its files.
  const deadline = Date.now() + 60000;
  while (managerAlive() && Date.now() < deadline) await sleep(500);
  // Small grace so the OS finishes releasing handles from the dying process.
  await sleep(750);

  // 2. 같은 설치본을 쓰는 다른 매니저와 설치를 한 번에 하나로. 재기동만 할 때는 잠그지 않는다.
  const releaseLock = npmSpec ? await acquireLock(lockPath) : function () {};

  // 3. Reinstall globally. shell:true on Windows resolves the npm.cmd shim.
  // --ignore-scripts: same reason as the POSIX path — provenance covers our own
  // tarball, not the transitive tree's install scripts. Bin linking is npm core,
  // not a lifecycle script, so the shim below is still created.
  const ok = !npmSpec ? true : releaseLock ? npmInstall(npmSpec) : false;

  // 설치가 됐다면 새 진입점이 실제로 뜨는지 확인하고, 못 뜨면 이전 버전으로
  // 되돌린 뒤 그 버전을 실패로 핀한다(이 매니저의 홈과 공유 상태 양쪽). 되돌리기가
  // 실패해도 아래가 그대로 재기동하므로 운영자가 매니저 없는 상태로 남지는 않는다.
  let root = ok && npmSpec ? globalRoot() : '';
  let rolledBack = false;
  if (ok && npmSpec && previousSpec) {
    const entry = root ? join(root, 'awb-agent-manager', 'dist', 'main.js') : '';
    if (!entrypointStarts(entry, expectVersion)) {
      if (npmInstall(previousSpec)) {
        rolledBack = true;
        root = globalRoot();
      }
      const version = String(previousSpec).split('@').pop();
      const pin = {
        version: version,
        badVersion: String(expectVersion),
        reason: 'installed build ' + String(expectVersion) + ' failed to start (helper probe) (bad build v' + String(expectVersion) + ')',
        pinnedAtMs: Date.now(),
      };
      writeJson(pinPath, pin);
      writeJson(sharedPinPath, pin);
    }
  }
  // 이 버전의 검증 대기 표시는 설치가 안 됐거나 되돌렸으면 끝났다.
  if (npmSpec && (!ok || rolledBack)) removeQuietly(verifyPath);
  if (releaseLock) releaseLock();

  // 4. Relaunch the manager. 이 홈의 서비스(예약 작업 · launchd 작업)가 있으면 그것으로 띄워
  // 새 프로세스가 감독 안에서 태어나게 한다 — 분리 자식으로 띄우면 서비스 밖이라, 서비스가 따로
  // 띄운 프로세스가 락에 막혀 계속 exit 2 로 끝나고(PC.VX · MacBook 실측) 업데이트 직후의
  // 부팅이 두 번으로 세어진다. 서비스가 이미 돌고 있으면 그 명령은 아무 일도 하지 않는다.
  let relaunch = null;
  try { relaunch = relaunchJson ? JSON.parse(relaunchJson) : null; } catch { relaunch = null; }
  if (Array.isArray(relaunch) && relaunch.length > 0) {
    const run = spawnSync(String(relaunch[0]), relaunch.slice(1).map(String), { stdio: 'ignore', windowsHide: true });
    if (run.status === 0 && !run.error) {
      removeQuietly(selfPath);
      process.exit(ok && !rolledBack ? 0 : 1);
    }
  }
  // A legacy service unit may still point at a source checkout's main.js; resolve
  // npm root -g and relaunch the package we just installed rather than jumping
  // back into that stale tree. (No backticks in this string — it is embedded in a
  // template literal.)
  let restartScript = managerScript;
  if (ok || rolledBack) {
    if (root) restartScript = join(root, 'awb-agent-manager', 'dist', 'main.js');
  }
  if (restartScript) {
    try {
      const child = spawn(nodePath, [restartScript, ...restartArgs, '--force'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch { /* nothing more the helper can do */ }
  }

  // 5. Best-effort self-cleanup of this temp helper file.
  removeQuietly(selfPath);
  process.exit(ok && !rolledBack ? 0 : 1);
})();
`;

/** Test-only accessor for the embedded helper source (so a test can `node
 *  --check` it and catch syntax rot in the string). */
export function _npmGlobalUpdaterSourceForTests(): string {
  return NPM_GLOBAL_UPDATER_SOURCE;
}

/**
 * Write the npm-global updater helper to the OS temp dir and return its path.
 * The temp location is deliberate: it lives OUTSIDE the global package tree npm
 * is about to replace, and node reads it fully into V8 at spawn (closing the fd)
 * so a later package reinstall can't disturb the running helper.
 */
function writeNpmGlobalUpdater(out: (msg: string) => void): string {
  const helperPath = join(tmpdir(), `awb-agent-manager-updater-${process.pid}.mjs`);
  writeFileSync(helperPath, NPM_GLOBAL_UPDATER_SOURCE, 'utf8');
  out(`Self-update: staged npm-global updater helper at ${helperPath}`);
  return helperPath;
}

// ---------------------------------------------------------------------------
// npm-global self-update: SLSA provenance gate (2026-08-15 보안 감사)
// ---------------------------------------------------------------------------
// publish 쪽은 2026-08-10 감사 이후 `npm publish --provenance` 로 Sigstore SLSA
// 증명을 남긴다. 하지만 **소비 쪽은 그 증명을 한 번도 확인하지 않았다** — 이
// 경로는 `npm install -g awb-agent-manager@latest` 를 그대로 실행하고, 받은
// tarball 이 우리 CI 에서 나온 것인지 묻지 않은 채 fleet 전체를 재시작한다.
// 즉 publish 워크플로의 NPM_TOKEN(Automation, 2FA bypass)이 유출되면 공격자가
// 올린 임의 tarball 이 self-update 를 타고 모든 매니저 호스트에서 실행된다.
//
// 왜 이 게이트가 실효가 있나: provenance 증명은 GitHub Actions 의 OIDC 토큰으로
// Sigstore 에 서명해야만 만들어진다. 유출된 npm 토큰만 쥔 공격자는 tarball 은
// 올릴 수 있어도 provenance 는 만들 수 없다. 따라서 "증명 없는 버전은 설치하지
// 않는다"는 규칙 하나가 그 시나리오를 통째로 막는다.
//
// fail-closed: 레지스트리 조회 실패/파싱 실패/증명 없음 — 전부 설치 거부다.
// 애매한 오류에 설치를 강행하는 fail-open 은 publish 워크플로의 probe-exists
// 단계에서 이미 한 번 막은 실수라 여기서도 반복하지 않는다. 거부의 결과는
// "업데이트가 안 된다"일 뿐 매니저는 계속 돌아가므로 안전한 실패 방향이다.
// 복구용 탈출구는 AWB_SELF_UPDATE_ALLOW_UNVERIFIED=1 (명시적 opt-in) 하나뿐.
const PROVENANCE_BYPASS_ENV = 'AWB_SELF_UPDATE_ALLOW_UNVERIFIED';
const SLSA_PREDICATE_PREFIX = 'https://slsa.dev/provenance/';

export interface ProvenanceVerdict {
  /** true = 레지스트리 최신 버전이 SLSA provenance 증명을 갖고 있다. */
  ok: boolean;
  /** 검증에 성공한 정확한 버전. 설치 spec 을 이 값으로 고정한다. */
  version: string | null;
  /** 사람이 읽는 판정 사유 (거부 시 그대로 SelfUpdateResult.summary 에 실린다). */
  reason: string;
  /** 증명이 나쁜 것이 아니라 npm 이 답하지 못해 읽지 못했으면 그 종류. */
  npmProblem?: NpmProblemKind;
}

/**
 * `npm view <pkg>@<channel> version dist.attestations --json` 의 stdout 을 판정.
 *
 * 순수 함수로 분리한 이유: 네트워크 없이 "공격자가 만들 수 있는 응답"들
 * (증명 필드 없음 / provenance 없음 / predicateType 위조)을 단위 테스트로
 * 직접 먹여볼 수 있어야 게이트가 실제로 무는지 증명된다.
 */
export function parseProvenanceView(stdout: string): ProvenanceVerdict {
  const text = String(stdout ?? '');
  // npm 은 warn 을 stderr 로 보내지만, 셸 래퍼가 섞어 넘길 수 있으니 첫 `{` 부터 판다.
  const start = text.indexOf('{');
  if (start < 0) {
    return { ok: false, version: null, reason: 'npm view returned no JSON object' };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return { ok: false, version: null, reason: 'npm view output was not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, version: null, reason: 'npm view output was not a metadata object' };
  }

  const version = typeof parsed.version === 'string' ? parsed.version.trim() : '';
  if (!/^\d+\.\d+\.\d+/.test(version)) {
    return { ok: false, version: null, reason: `npm view returned no usable version (${JSON.stringify(parsed.version)?.slice(0, 60)})` };
  }

  // 필드를 여러 개 요청하면 npm 은 평평한 `"dist.attestations"` 키로 준다.
  // 단일 필드/전체 문서 조회 형태(dist.attestations 중첩)도 같이 받아준다.
  const attestations =
    parsed['dist.attestations'] ??
    (parsed.dist && typeof parsed.dist === 'object' ? parsed.dist.attestations : undefined);
  if (!attestations || typeof attestations !== 'object') {
    return { ok: false, version, reason: `${MANAGER_PACKAGE_NAME}@${version} has no npm attestations (unsigned publish — refusing)` };
  }
  const provenance = (attestations as any).provenance;
  if (!provenance || typeof provenance !== 'object') {
    return { ok: false, version, reason: `${MANAGER_PACKAGE_NAME}@${version} has attestations but no provenance predicate (refusing)` };
  }
  const predicateType = typeof provenance.predicateType === 'string' ? provenance.predicateType : '';
  if (!predicateType.startsWith(SLSA_PREDICATE_PREFIX)) {
    return { ok: false, version, reason: `${MANAGER_PACKAGE_NAME}@${version} provenance predicate is not SLSA (${predicateType.slice(0, 80) || 'absent'}) — refusing` };
  }
  const url = typeof (attestations as any).url === 'string' ? (attestations as any).url : '';
  if (!url.startsWith('https://')) {
    return { ok: false, version, reason: `${MANAGER_PACKAGE_NAME}@${version} attestation bundle is not served over https — refusing` };
  }

  return { ok: true, version, reason: `${MANAGER_PACKAGE_NAME}@${version} carries SLSA provenance (${predicateType})` };
}

/** 명시적 opt-in 탈출구. 레지스트리가 증명을 못 내주는 장애 상황의 운영 복구용. */
function provenanceGateBypassed(): boolean {
  const v = String(process.env[PROVENANCE_BYPASS_ENV] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/**
 * 레지스트리에서 최신 버전 + 그 버전의 provenance 증명을 함께 읽어 판정한다.
 * 조회 자체가 실패하면 fail-closed (ok=false).
 */
async function verifyNpmGlobalProvenance(
  out: (msg: string) => void,
  channel: string,
): Promise<ProvenanceVerdict> {
  const r = await callNpm(['view', npmChannelSpec(channel), 'version', 'dist.attestations', '--json'], {
    log: npmLog(out),
  });
  if (r.problem) {
    return {
      ok: false,
      version: null,
      reason: `could not read publish provenance: ${r.problem.detail}`,
      npmProblem: r.problem.kind,
    };
  }
  const verdict = parseProvenanceView(r.stdout);
  out(`Self-update: provenance check — ${verdict.reason}`);
  return verdict;
}

/**
 * npm-global self-update: stage a detached helper, hand it our pid + restart
 * command, then shut ourselves down so it can reinstall + relaunch. This is the
 * helper process specifically so the `npm i -g` runs AFTER we exit (Windows
 * can't replace a running node process's own package dir — EBUSY/EPERM).
 */
async function runNpmGlobalSelfUpdate(
  opts: SelfUpdateOpts,
  out: (msg: string) => void,
  channel: string,
  /** 전역 설치본의 진입점(`npm root -g` 아래). 설치 뒤 이 파일을 띄워 본다. */
  entrypoint: string,
): Promise<SelfUpdateResult> {
  const current = getRunningVersion();
  const channelSpec = npmChannelSpec(channel);
  const ports = resolvePorts(opts, out);
  let installed = ports.installedVersion() || current;
  const shared = resolveSharedDirs(opts);
  out(
    `Self-update: npm-global mode (running v${current}` +
      `${installed !== current ? `, installed v${installed}` : ''}) — target ${channelSpec}`,
  );

  // 설치 전에 증명을 먼저 본다. dry-run 보다도 앞에 두는 이유: dry-run 의 목적이
  // "이 업데이트가 실제로 진행될지"를 보고하는 것이라, 거부될 업데이트를
  // "would run" 이라고 보고하면 거짓말이 된다.
  const verdict = await ports.verifyProvenance(channel);
  if (!verdict.ok) {
    if (!provenanceGateBypassed()) {
      const summary = `npm-global update refused: ${verdict.reason}`;
      out(`Self-update: ${summary}`);
      return {
        changed: false,
        summary,
        ...(verdict.npmProblem ? { code: NPM_PROBLEM_CODE[verdict.npmProblem] } : {}),
      };
    }
    out(`Self-update: ${PROVENANCE_BYPASS_ENV} set — proceeding despite unverified provenance`);
  }

  // ticket b831b896 review round 2: nothing upstream of this ever compared
  // current-vs-latest — every call unconditionally reinstalled, even a
  // no-op reinstall of the version already running. That made an
  // already-latest / auto-update-off manager pay the full drain-wait below
  // for a restart that was never going to happen. verdict.version is the
  // exact version we'd install (resolved + provenance-verified above), so
  // this is the earliest point we can know "is there actually anything to
  // do" — skip before it costs a session-drain check or an npm install.
  if (verdict.version && compareSemver(verdict.version, current) <= 0) {
    const summary =
      `npm-global update skipped: already running v${current} (registry has v${verdict.version})` +
      (restartRequiredFor(current, installed)
        ? ` — note: disk has v${installed}; use restart_manager / SIGUSR2 to load it`
        : '');
    out(`Self-update: ${summary}`);
    return { changed: false, summary, upToDate: true, code: 'up_to_date' };
  }

  // 복귀 핀이 가리키는 실패 버전은 자동·수동(버전 지정이 없어 같은 경로) 막론하고
  // 설치하지 않는다 — 재시도 루프 방지(정책 G). 새 버전은 이 게이트와 무관하다.
  // 해제(해당 버전 재시도)는 핀 파일 삭제 = 사람만 한다.
  const badPin = readEffectiveUpdatePin(opts.stateDir, resolveSharedDirs(opts).installDir);
  if (verdict.version && isPinnedBadVersion(badPin, verdict.version)) {
    const summary =
      `npm-global update skipped: v${verdict.version} failed before and is pinned against reinstall` +
      (badPin?.reason ? ` (${badPin.reason})` : '') +
      ` — newer versions are unaffected; delete ${updatePinPath(opts.stateDir)} to retry it (operator only)`;
    out(`Self-update: ${summary}`);
    return { changed: false, summary };
  }

  // 같은 설치본을 쓰는 다른 매니저가 지금 설치하고 있으면 끝날 때까지 기다린 뒤 다시 본다 —
  // 두 `npm install -g` 가 한 전역 prefix 를 두고 경쟁하면 서로의 설치를 깨뜨린다. 그쪽이 같은
  // 버전을 올렸다면 아래에서 재기동만 하게 된다.
  if (shared.hostDir && !opts.noReExec) {
    const waited = await waitForSharedInstallIdle(shared.hostDir, out);
    if (!waited.idle) {
      const summary =
        `npm-global update deferred: another manager on this machine is still installing ` +
        `(pid=${waited.holder?.pid ?? '?'}${waited.holder?.home ? `, ${waited.holder.home}` : ''}) — try again when it finishes`;
      out(`Self-update: ${summary}`);
      return { changed: false, summary, deferred: true };
    }
    if (waited.waitedMs > 0) {
      installed = ports.installedVersion() || installed;
      out(`Self-update: shared install finished after ${Math.round(waited.waitedMs / 1000)}s — disk now has v${installed}`);
    }
  }

  // 디스크에 이미 대상(또는 그보다 새) 빌드가 있으면 설치는 건너뛰고 **재기동만** 한다.
  // 프로세스 밖에서 `npm i -g` 가 먼저 돈 경우다(rolf 에서 세션이 그렇게 했다) — 예전엔
  // 디스크 값을 "현재" 로 읽어 "이미 최신" 으로 끝냈고, 실행 중 프로세스는 옛 코드로
  // 남았다. 같은 장비의 다른 매니저가 먼저 올린 경우도 여기로 온다.
  const restartOnly = !!verdict.version && compareSemver(installed, verdict.version) >= 0;

  // ticket 9408b308: 운영자가 명시적으로 지시한 개시라면, 여기서 확정된 대상
  // 버전을 이 호스트의 승인으로 기록한다. 이 지점인 이유는 "승인 시점 = 새
  // 버전이 실제로 있고 provenance 를 통과했을 때"라는 계약 그대로이기 때문이다
  // — 위 두 게이트를 통과하지 못한 호출은 승인으로 남지 않는다.
  if (opts.approvalSource && verdict.version) {
    try {
      writeUpdateApproval(
        { version: verdict.version, source: opts.approvalSource, approvedAtMs: Date.now() },
        opts.stateDir,
      );
      out(
        `Self-update: recorded operator approval for v${verdict.version} via ${opts.approvalSource} ` +
          `(${updateApprovalPath(opts.stateDir)})`,
      );
    } catch (err: any) {
      // 승인 기록 실패가 설치 자체를 막아서는 안 된다 — 운영자가 방금 지시한
      // 개시이고, 기록은 "다음 창에 다시 묻지 않기" 위한 편의일 뿐이다.
      out(`Self-update: could not record operator approval (continuing): ${err?.message ?? err}`);
    }
  }

  // 검증된 정확한 버전으로 설치 spec 을 고정한다. dist-tag(`@latest`/`@next`) 를
  // 검증한 뒤 다시 같은 태그로 설치하면 그 사이 태그가 옮겨간 tarball 이 들어오는
  // TOCTOU 구멍이 남는다 — 검증한 바이트와 설치하는 바이트가 같아야 게이트가
  // 의미를 갖는다.
  const installSpec =
    verdict.ok && verdict.version ? `${MANAGER_PACKAGE_NAME}@${verdict.version}` : channelSpec;

  // Dry-run / test hook: report intent without spawning the helper or exiting.
  if (opts.noReExec) {
    const summary = restartOnly
      ? `npm-global update: v${installed} is already installed on disk (running v${current}) — would restart to load it (re-exec skipped)`
      : `npm-global update: would run \`npm install -g --ignore-scripts ${installSpec}\` + restart (re-exec skipped)`;
    out(`Self-update: ${summary}`);
    return { changed: true, summary, willReExec: false };
  }

  // Running work does not hold the update back (it used to wait up to 10 min
  // for sessions to drain, so busy hosts kept deferring): the restart path
  // saves it first and AWB resumes it after the restart — see
  // setPlannedRestartHook below and restart-resume.ts.

  // ticket 23753dc7 (정책 G): 이 버전에 대한 설치 실패가 누적돼 있으면 상한과
  // 백오프를 먼저 본다. 카운터는 파일에 있으므로 재기동을 넘어 이어진다 —
  // 메모리에 두면 매번 0부터 다시 세어 상한이 무의미해진다.
  if (restartOnly) {
    // 재기동하기 전에 디스크의 빌드가 뜨는지 확인한다 — 손으로 설치한 빌드가 깨져
    // 있으면 systemd 의 Restart=on-failure 루프에 빠지기 전에 여기서 멈춘다.
    const probe = await ports.probe({ expectVersion: installed, entrypoint });
    if (!probe.ok) {
      const summary =
        `npm-global update refused: installed build v${installed} on disk failed to start (${probe.detail}) — ` +
        `staying on running v${current}; reinstall it (npm i -g --ignore-scripts ${MANAGER_PACKAGE_NAME}@${installed})`;
      out(`Self-update: ${summary}`);
      return { changed: false, summary };
    }
    // 설치 경로와 같은 부팅 검증을 건다: 새 빌드가 하트비트 한 번을 못 내면 실행 중이던
    // 버전으로 되돌린다. 되돌릴 대상의 provenance 를 확인하지 못하면 검증 없이 재기동한다
    // (설치는 이미 끝난 상태라 거부해 봐야 옛 코드로 남을 뿐이다).
    //
    // 같은 장비의 다른 매니저가 설치한 빌드면 그쪽이 검증을 맡는다(이미 검증했거나 하는 중).
    // 여기서 또 검증을 걸면 이 인스턴스의 사정(서버가 잠시 안 보임 등)으로 공유 디스크를
    // 되돌려 멀쩡히 도는 그쪽까지 끌어내린다.
    const sharedVerify = readHostVerify(shared.installDir);
    const verifiedElsewhere =
      sharedVerify &&
      sharedVerify.version === installed &&
      (sharedVerify.phase === 'verified' || hostVerifyPending(sharedVerify, installed));
    const rollbackSpec = verifiedElsewhere
      ? ''
      : await resolveVerifiedRollbackSpec({
          previousVersion: current,
          verifyProvenance: ports.verifyProvenance,
          out,
        });
    if (verifiedElsewhere) {
      out(
        `Self-update: v${installed} on disk was installed by another manager on this machine ` +
          `(${sharedVerify!.home || 'unknown home'}, ${sharedVerify!.phase}) — restarting into it without arming a second boot verification`,
      );
    } else if (rollbackSpec) {
      const record = newInstallRecord({ previousVersion: current, targetVersion: installed, nowMs: Date.now(), carryFrom: null });
      writeBootVerificationRecord(withAwaitingBoot(record, Date.now()), opts.stateDir);
      writeHostVerify(shared.installDir, { version: installed, previous_version: current, phase: 'verifying' });
      out(`Self-update: boot verification armed for v${installed} (rollback target v${current} if no heartbeat succeeds)`);
    } else {
      out(`Self-update: no verified rollback target for v${current} — restarting into v${installed} without boot verification`);
    }
    const summary = `npm-global update: v${installed} already installed on disk (running v${current}); restarting manager to load it`;
    out(`Self-update: ${summary}`);
    _lastReExecScheduled = true;
    _pendingRestartReason = 'self_update_restart';
    setTimeout(() => ports.restart(), 1500).unref?.();
    return { changed: true, summary, willReExec: true, code: 'restarting' };
  }

  const targetVersion = verdict.version ?? '';
  const nowMs = Date.now();
  // 대상 버전을 특정하지 못하는 경우는 provenance 게이트를 명시적으로 우회한
  // (AWB_SELF_UPDATE_ALLOW_UNVERIFIED) 경로뿐이다. 버전 이름이 없으면 "지금 도는
  // 것이 새 빌드인가"를 다음 부팅에서 판정할 수 없으므로, 있지도 않은 기록을
  // 남기는 대신 부팅 검증 없이 진행한다는 사실을 로그로 밝힌다.
  const trackable = /^\d+\.\d+\.\d+/.test(targetVersion);
  const priorRecord = trackable ? readBootVerificationRecord(opts.stateDir) : null;
  const carried =
    priorRecord && priorRecord.targetVersion === targetVersion ? priorRecord : null;
  if (trackable) {
    const retry = evaluateInstallRetryGate({
      installFailures: carried?.installFailures ?? 0,
      lastFailureAtMs: carried?.lastInstallFailureAtMs ?? null,
      nowMs,
      // 리뷰 지적 2: `?? true` 로 두면 이 분기가 프로덕션에서 영원히 죽은
      // 코드가 된다. 환경변수를 실제로 읽어 판정한다 — 미설정이면 창 없음이라
      // 항상 true 라서 현행 동작은 그대로다.
      withinWindow: opts.withinWindow ?? withinMaintenanceWindowNow(),
    });
    if (retry.summary) out(`Self-update: ${retry.summary}`);
    if (!retry.proceed) {
      return { changed: false, summary: retry.summary!, deferred: retry.stop ? undefined : true };
    }
  } else {
    out(
      'Self-update: install target version is unknown (provenance gate bypassed) — ' +
        'proceeding without boot verification or rollback tracking',
    );
  }

  // 리뷰 라운드 3 — **되돌릴 수 없는 업데이트는 시작하지 않는다.**
  //
  // 복귀 대상의 provenance 를 설치보다 먼저 확보한다. 확보하지 못하면 여기서
  // 멈춘다. 앞선 라운드에서는 이 경우 "복귀만 끄고 설치는 진행"했는데, 그러면
  // 헬퍼의 부팅 프로브까지 함께 꺼져 불량 빌드를 검증 없이 재기동하게 된다 —
  // 미검증 이전 버전 설치는 막으면서 안전망 전체를 끄는 더 나쁜 교환이었다.
  //
  // 두 플랫폼 모두에 건다. Windows 는 부모가 종료한 뒤 헬퍼가 설치하므로 되돌릴
  // 주체가 아예 없고, POSIX 도 프로브가 불량 빌드를 잡아낸 뒤 되돌리지 못하면
  // 디스크에 불량 빌드가 남아 다음 재시작이 치명적이 된다. 정책 E 의 예외는
  // 명시적 opt-in 하나뿐이며, 그 경우 resolveVerifiedRollbackSpec 이 spec 을
  // 돌려주므로 이 게이트는 통과한다.
  let rollbackVerdict: ProvenanceVerdict | null = null;
  const rollbackSpec = trackable
    ? await resolveVerifiedRollbackSpec({
        previousVersion: current,
        verifyProvenance: async (version) => (rollbackVerdict = await ports.verifyProvenance(version)),
        out,
      })
    : '';
  if (trackable && !rollbackSpec) {
    // 콜백 안에서 채운 값이라 타입 좁히기가 null 로 남는다.
    const refused = rollbackVerdict as ProvenanceVerdict | null;
    const summary =
      `npm-global update refused: no verified rollback target for v${current} — ` +
      `refusing to install a version that could not be rolled back` +
      (refused?.reason ? ` (${refused.reason})` : '');
    out(`Self-update: ${summary}`);
    return {
      changed: false,
      summary,
      ...(refused?.npmProblem ? { code: NPM_PROBLEM_CODE[refused.npmProblem] } : {}),
    };
  }

  // 설치 **전에** 현재 버전을 기록한다. 이 한 줄이 복귀 대상을 결정한다 —
  // 설치가 끝난 뒤에는 "직전에 무엇이 돌고 있었는지"를 알 방법이 없다.
  const installRecord = trackable
    ? newInstallRecord({ previousVersion: current, targetVersion, nowMs, carryFrom: carried })
    : null;
  if (installRecord) {
    writeBootVerificationRecord(installRecord, opts.stateDir);
    out(
      `Self-update: recorded rollback target v${current} before installing v${targetVersion} ` +
        `(attempt ${installRecord.installFailures + 1} of ${MAX_INSTALL_ATTEMPTS})`,
    );
  }

  // POSIX can replace the package files while Node has the old modules mapped.
  // Install FIRST and restart only after npm succeeds. 이전의 범용 exit-first
  // 방식은 systemd의 Restart=on-failure와 경합했다: 분리된(detached) 헬퍼가
  // 아직 대기 중이거나 설치 중인데도 systemd가 5초 뒤 예전 패키지를 다시
  // 띄웠고, 그 시점엔 이미 명령이 성공을 보고한 뒤였다.
  if (process.platform !== 'win32') {
    // 같은 설치본을 쓰는 다른 매니저와 설치·프로브·되돌리기를 한 번에 하나로 묶는다. 잠금을 쥔
    // 동안 그쪽은 기다리고(waitForSharedInstallIdle), 따라가기도 멈춘다.
    let releaseShared: () => void;
    try {
      releaseShared = await lockSharedInstall(shared.hostDir, out);
    } catch (err: any) {
      const summary = `npm-global update deferred: ${err?.message ?? err}`;
      out(`Self-update: ${summary}`);
      return { changed: false, summary, deferred: true };
    }
    try {
      const installed = await ports.install(installSpec);
      if (!installed.ok) {
        // ticket 23753dc7 (정책 G): POSIX 는 설치를 인-프로세스로 돌아 실패를
        // 직접 본다. 그 자리에서 카운터를 올려 영속화한다 — 다음 시도가 다른
        // 프로세스일 수 있으므로 메모리에 남기면 상한이 성립하지 않는다.
        if (installRecord) {
          const failed = withInstallFailure(installRecord, Date.now(), installed.detail);
          writeBootVerificationRecord(failed, opts.stateDir);
          out(`Self-update: ${failed.reason}`);
        }
        const summary = `npm-global update failed: ${installed.detail}`;
        out(`Self-update: ${summary}`);
        return { changed: false, summary };
      }
      // 리뷰 지적 1 — **재기동을 넘기기 전에** 새 진입점을 한 번 띄워 본다.
      // 구문 오류·누락 모듈·최상위 import 예외로 죽는 빌드는 매니저 런타임 안의
      // 어떤 검증에도 도달하지 못하므로, 아직 이전 빌드를 메모리에 들고 살아
      // 있는 지금이 그런 실패를 관측할 수 있는 유일한 지점이다.
      if (installRecord) {
        const probe = await ports.probe({ expectVersion: targetVersion, entrypoint });
        if (!probe.ok) {
          out(
            `Self-update: new build v${targetVersion} failed to start — ${probe.detail}; ` +
              `not restarting into it`,
          );
          // 재기동하지 않는다. 되돌리고 나면 이 프로세스가 그대로 이전 버전이라
          // 재기동할 이유가 없고, 하지 않는 편이 훨씬 안전하다.
          const rolled = await runRollbackInstall(opts, out, installRecord, null, {
            restartAfter: false,
            sharedLockHeld: true,
          });
          if (!rolled.restoredInPlace) {
            // 디스크에는 뜨지 않는 빌드가 남았다 — "되돌렸다" 고 알리면 다음 재시작에서야 드러난다.
            const summary =
              `npm-global update failed: v${targetVersion} does not start (${probe.detail}) and going back failed too ` +
              `(${rolled.summary}) — v${current} runs until the next restart; before that, run on the host: ` +
              `npm install -g ${MANAGER_PACKAGE_NAME}@${current}`;
            out(`Self-update: ${summary}`);
            return { changed: false, summary };
          }
          const summary =
            `npm-global update rolled back: v${targetVersion} failed to start (${probe.detail})`;
          out(`Self-update: ${summary}`);
          return { changed: true, summary, code: 'rolled_back' };
        }
        out(`Self-update: new build v${targetVersion} starts cleanly — ${probe.detail}`);
        // 프로브를 통과했다. 남은 판정은 "재기동 뒤 하트비트 1회 성공"이다.
        writeBootVerificationRecord(withAwaitingBoot(installRecord, Date.now()), opts.stateDir);
        // 같은 설치본을 쓰는 다른 매니저는 이 검증이 끝날 때까지 따라오지 않는다.
        writeHostVerify(shared.installDir, { version: targetVersion, previous_version: current, phase: 'verifying' });
      }
    } finally {
      releaseShared();
    }
    const summary = `npm-global update installed ${installSpec}; restarting manager`;
    out(`Self-update: ${summary}`);
    if (installRecord) {
      out(
        `Self-update: boot verification armed for v${targetVersion} ` +
          `(rollback target v${current} if no heartbeat succeeds)`,
      );
    }
    _lastReExecScheduled = true;
    _pendingRestartReason = 'self_update_restart';
    setTimeout(() => ports.restart(), 1500).unref?.();
    return { changed: true, summary, willReExec: true, code: 'restarting' };
  }

  // Windows cannot replace files in the running package tree. Keep the
  // exit-first helper there, where no systemd restart race exists.
  let helperPath: string;
  try {
    helperPath = writeNpmGlobalUpdater(out);
  } catch (err: any) {
    const summary = `npm-global update failed: could not stage updater helper: ${err?.message ?? err}`;
    // 헬퍼를 못 띄웠으면 설치는 시작조차 못 했다 — 여기서 세고 phase 를
    // install_failed 로 옮겨야 다음 부팅이 같은 실패를 두 번 세지 않는다.
    if (installRecord) {
      writeBootVerificationRecord(
        withInstallFailure(installRecord, Date.now(), `could not stage updater helper: ${err?.message ?? err}`),
        opts.stateDir,
      );
    }
    out(`Self-update: ${summary}`);
    return { changed: false, summary };
  }

  const nodePath = process.execPath;
  const scriptPath = process.argv[1] || '';
  // Strip any pre-existing --force / -f so the helper's appended --force doesn't
  // accumulate across updates (mirrors reExecManager's argv hygiene).
  const baseArgs = (process.argv.slice(2) || []).filter((a) => a !== '--force' && a !== '-f');
  // 헬퍼는 부모가 종료한 뒤에 설치하므로, 프로브·복귀에 필요한 것을 전부 argv 로
  // 넘겨야 한다(리뷰 지적 1). 대상 버전을 특정할 수 없으면(provenance 우회 경로)
  // 빈 문자열을 넘겨 헬퍼가 프로브를 건너뛰고 기존 동작 그대로 돌게 한다.
  // rollbackSpec 은 위 게이트에서 이미 확보했다 — trackable 이면 반드시 비어
  // 있지 않다(비었다면 업데이트 자체가 거부돼 여기까지 오지 않는다). 따라서
  // 헬퍼는 항상 프로브와 복귀 대상을 함께 받는다.
  // 설치 뒤 재기동은 이 홈의 예약 작업이 있으면 그것으로 — 새 프로세스가 감독 안에서 태어난다.
  const supervision = detectServiceSupervision();
  const helperArgs = [
    helperPath,
    String(process.pid),
    installSpec,
    trackable ? targetVersion : '',
    rollbackSpec,
    trackable ? updatePinPath(opts.stateDir) : '',
    trackable && shared.installDir ? updatePinPath(shared.installDir) : '',
    shared.hostDir ? hostLockPath(shared.hostDir, managerInstallLockName()) : '',
    trackable && shared.installDir ? hostVerifyPath(shared.installDir) : '',
    supervision ? JSON.stringify(supervision.relaunch) : '',
    nodePath,
    scriptPath,
    ...baseArgs,
  ];
  if (trackable) {
    // 헬퍼가 설치·검증을 끝낼 때까지 같은 설치본을 쓰는 다른 매니저는 이 빌드로 따라오지 않는다.
    writeHostVerify(shared.installDir, { version: targetVersion, previous_version: current, phase: 'verifying' });
  }

  out(`Self-update: spawning detached npm-global updater (reinstalls after pid=${process.pid} exits)`);
  try {
    const child = spawn(nodePath, helperArgs, {
      detached: true,
      stdio: 'ignore',
      // Run from tmp, NOT the package dir, so npm can freely replace the global
      // node_modules/awb-agent-manager tree.
      cwd: tmpdir(),
      env: process.env,
      shell: false,
      windowsHide: true,
    });
    child.unref();
    // 매니저가 내려가는 순간부터 헬퍼가 설치를 끝낼 때까지 같은 설치본을 쓰는 프로세스(이 홈의
    // 예약 작업이 띄우는 것 포함)가 반쯤 바뀐 빌드로 부팅하지 않도록, 잠금을 헬퍼 이름으로 지금 쥔다.
    if (shared.hostDir && child.pid) {
      try {
        await acquireHostLock(hostLockPath(shared.hostDir, managerInstallLockName()), 'manager-install (updater helper)', {
          holderPid: child.pid,
          waitMs: 0,
        });
      } catch (err: any) {
        out(`Self-update: could not pre-lock the shared install for the helper (it will lock it itself): ${err?.message ?? err}`);
      }
    }
  } catch (err: any) {
    const summary = `npm-global update failed: could not spawn updater helper: ${err?.message ?? err}`;
    // 위 staging 실패와 같은 이유로 여기서 센다 — 설치는 시작되지 않았다.
    if (installRecord) {
      writeBootVerificationRecord(
        withInstallFailure(installRecord, Date.now(), `could not spawn updater helper: ${err?.message ?? err}`),
        opts.stateDir,
      );
    }
    out(`Self-update: ${summary}`);
    return { changed: false, summary };
  }

  const summary = `npm-global update scheduled: detached helper runs \`npm install -g --ignore-scripts ${installSpec}\` after exit, then restarts`;
  out(`Self-update: ${summary}`);
  // 기록은 'installing' 인 채로 둔다. 부모는 여기서 종료하므로 설치 결과를 볼
  // 수 없고, 판정은 다음 부팅이 "무슨 버전이 실제로 돌고 있는가"로 내린다:
  // 새 버전이면 부팅 검증, 이전 버전이면 설치 실패 1회로 센다.
  out(
    `Self-update: rollback target v${current} recorded; next boot decides install outcome for v${targetVersion}`,
  );

  // Same 1.5s tail as the git path: let the caller finish its ack POST + log
  // line, then shut down. The helper is already polling our pid. Keep the
  // in-flight flag set across the grace window (see runSelfUpdate's finally).
  _lastReExecScheduled = true;
  _pendingRestartReason = 'self_update_restart';
  setTimeout(() => {
    try {
      shutdownForNpmGlobalUpdate(out);
    } catch (err: any) {
      out(`Self-update: shutdown for npm-global update failed: ${err?.stack || err?.message || err}`);
    }
  }, 1500).unref?.();

  return { changed: true, summary, willReExec: true, code: 'restarting' };
}

/**
 * `npm install -g --ignore-scripts <spec>` 한 번. 정상 업데이트 경로와 복귀
 * 경로가 **같은 설치 명령**을 쓰도록 여기 한 곳에 둔다 — 복귀에만 다른 플래그가
 * 붙으면 "되돌린 버전에도 같은 게이트를 적용한다"는 정책 E 가 조용히 깨진다.
 *
 * `--ignore-scripts` — provenance 게이트는 **우리 tarball 의 출처**만 보증한다.
 * 그 아래 95개 전이 의존성은 `^` 범위로 그 시점 레지스트리에서 해석되므로,
 * 그중 하나가 postinstall 을 달고 들어오면 CVE 없이도 이 호스트에서 매니저
 * 권한으로 임의 코드가 돈다. 발행 트리의 install-script 패키지는 실측 0개이고
 * (scripts/audit-published-deps.mjs 가 매 cron 마다 그 0 을 재확인한다), bin
 * 링크는 lifecycle script 가 아니라 npm 코어 동작이라 이 플래그에 영향받지
 * 않는다 — 실측: `--ignore-scripts` 로 설치해도 bin 심링크·실행 모두 정상.
 */
async function npmGlobalInstall(
  out: (msg: string) => void,
  installSpec: string,
): Promise<{ ok: boolean; detail: string }> {
  out(`Self-update: npm install -g --ignore-scripts ${installSpec}`);
  const installed = await runAsync(
    'npm',
    ['install', '-g', '--ignore-scripts', installSpec],
    tmpdir(),
    BUILD_TIMEOUT_MS,
    (line) => out(`  [npm-global] ${line}`),
  );
  if (installed.ok) return { ok: true, detail: '' };
  return {
    ok: false,
    detail: installed.timedOut
      ? `npm install did not finish within ${Math.round(BUILD_TIMEOUT_MS / 60_000)} min`
      : npmFailureLine(installed),
  };
}

/** 다른 매니저의 설치를 기다리는 상한. npm 설치 상한(10분)에 프로브·되돌리기 여유를 더했다. */
const SHARED_INSTALL_WAIT_MS = 15 * 60_000;

/**
 * 같은 설치본을 쓰는 다른 매니저(또는 그 업데이터 헬퍼)가 설치 잠금을 쥐고 있으면 풀릴 때까지
 * 기다린다. 기다리기만 하고 쥐지는 않는다.
 */
async function waitForSharedInstallIdle(
  hostDir: string,
  out: (msg: string) => void,
  maxWaitMs: number = SHARED_INSTALL_WAIT_MS,
): Promise<{ idle: boolean; waitedMs: number; holder: HostLockHolder | null }> {
  const started = Date.now();
  const name = managerInstallLockName();
  let holder = liveHostLockHolder(hostDir, name);
  if (!holder) return { idle: true, waitedMs: 0, holder: null };
  out(
    `Self-update: another manager on this machine is installing the shared build ` +
      `(pid=${holder.pid}${holder.home ? `, ${holder.home}` : ''}) — waiting for it to finish`,
  );
  while (holder && Date.now() - started < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 2000));
    holder = liveHostLockHolder(hostDir, name);
  }
  return { idle: !holder, waitedMs: Date.now() - started, holder };
}

/** 설치 잠금을 쥔다(공유 꺼짐이면 아무것도 안 한다). 못 쥐면 HostLockBusyError. */
async function lockSharedInstall(hostDir: string | null, out: (msg: string) => void): Promise<() => void> {
  if (!hostDir) return () => {};
  try {
    return await acquireHostLock(hostLockPath(hostDir, managerInstallLockName()), 'manager-install', {
      waitMs: SHARED_INSTALL_WAIT_MS,
      pollMs: 2000,
      onWait: (h) =>
        out(
          `Self-update: waiting for another manager's install to finish ` +
            `(pid=${h.pid}${h.home ? `, ${h.home}` : ''})`,
        ),
    });
  } catch (err) {
    if (err instanceof HostLockBusyError) {
      throw new Error(`another manager on this machine is still installing (${err.message})`);
    }
    throw err;
  }
}

/** npm 전역 폴더 아래 이 패키지의 진입점. */
function managerEntrypointUnder(npmRoot: string): string {
  return join(npmRoot, MANAGER_PACKAGE_NAME, 'dist', 'main.js');
}

/**
 * 방금 설치한 진입점을 **실제로 실행해** 뜨는지 확인한다 (ticket 23753dc7 리뷰 1).
 *
 * 왜 필요한가: 부팅 검증을 매니저 런타임 안에 두면, 정작 대표적인 "설치 성공 후
 * 부팅 실패" — 깨진 구문, 누락 모듈, 최상위 import 예외 — 는 검증 코드까지
 * 도달하지도 못한다. 그런 빌드는 systemd 가 무한 재시작할 뿐 되돌릴 주체가 없다.
 * 그래서 **재기동을 넘기기 전에**, 아직 이전 빌드를 메모리에 들고 살아 있는
 * 지금 프로세스가 새 진입점을 자식으로 한 번 띄워 본다.
 *
 * 프로브는 `--version` 이다. 이 플래그는 main() 의 아주 앞쪽에서 처리되지만 그
 * 시점엔 **모듈 그래프 전체가 이미 로드된 뒤**라(정적 import), 위 실패 클래스가
 * 전부 여기서 드러난다. 런타임은 시작하지 않으므로 부작용도 없다. 오래전부터
 * 있던 플래그라 되돌릴 이전 버전에서도 동작한다 — 새 빌드에 새 플래그를
 * 요구했다면 그 자체가 또 하나의 실패 지점이 됐을 것이다.
 *
 * 출력 버전까지 대조한다: npm 이 성공을 보고했는데 정작 파일이 안 바뀐 경우를
 * (다른 prefix 로 설치되는 등) 여기서 잡는다.
 */
export async function probeInstalledEntrypoint(input: {
  expectVersion: string;
  entrypoint?: string | null;
  /** 한 번 띄워 기다리는 한도들. 넘기면 다음 한도로 다시 띄운다. */
  limitsMs?: readonly number[];
}): Promise<EntrypointProbeResult> {
  let entrypoint = input.entrypoint ?? null;
  if (!entrypoint) {
    const npm = await npmGlobalRoot();
    if (npm.problem) return { ok: false, reportedVersion: null, detail: npm.problem.detail };
    entrypoint = managerEntrypointUnder(npm.root);
  }
  if (!existsSync(entrypoint)) {
    return { ok: false, reportedVersion: null, detail: `entrypoint missing: ${entrypoint}` };
  }
  const limits = input.limitsMs?.length ? input.limitsMs : ENTRYPOINT_PROBE_LIMITS_MS;
  let r = await runAsync(process.execPath, [entrypoint, '--version'], tmpdir(), limits[0]);
  for (const limit of limits.slice(1)) {
    if (!r.timedOut) break;
    r = await runAsync(process.execPath, [entrypoint, '--version'], tmpdir(), limit);
  }
  if (r.timedOut) {
    const waited = Math.round(limits.reduce((sum, ms) => sum + ms, 0) / 1000);
    return { ok: false, reportedVersion: null, detail: `entrypoint did not start within ${waited}s` };
  }
  if (!r.ok) {
    // npm 설치 로그와 달리 node 크래시는 **첫 줄 쪽**에 원인이 있고 뒤는 스택과
    // 러너 배너다. 운영자 로그에 "Node.js v22.x" 만 남으면 아무 쓸모가 없으므로
    // 에러로 보이는 첫 줄을 고르고, 없을 때만 마지막 줄로 떨어진다.
    const lines = (r.stderr.trim() || r.stdout.trim()).split('\n').map((l) => l.trim()).filter(Boolean);
    const detail =
      lines.find((l) => /(Error|error|Cannot find|SyntaxError|ERR_)/.test(l)) ||
      lines[lines.length - 1] ||
      `exit=${r.exitCode}${r.signal ? ` signal=${r.signal}` : ''}`;
    return { ok: false, reportedVersion: null, detail: detail.slice(0, 240) };
  }
  const reportedVersion = r.stdout.split('\n').map((x) => x.trim()).filter(Boolean).pop() || '';
  if (reportedVersion !== input.expectVersion) {
    return {
      ok: false,
      reportedVersion: reportedVersion || null,
      detail: `entrypoint reports v${reportedVersion || '?'} but v${input.expectVersion} was installed`,
    };
  }
  return { ok: true, reportedVersion, detail: `entrypoint started and reports v${reportedVersion}` };
}

/** 주입된 포트를 실제 구현으로 채운다. 프로덕션 호출부는 ports 를 넘기지 않는다. */
function resolvePorts(opts: SelfUpdateOpts, out: (msg: string) => void): Required<SelfUpdatePorts> {
  const p = opts.ports ?? {};
  return {
    install: p.install ?? ((spec) => npmGlobalInstall(out, spec)),
    verifyProvenance: p.verifyProvenance ?? ((channel) => verifyNpmGlobalProvenance(out, channel)),
    restart: p.restart ?? (() => reExecManager(out)),
    probe: p.probe ?? ((input) => probeInstalledEntrypoint(input)),
    npmRoot: p.npmRoot ?? (() => npmGlobalRoot({ log: npmLog(out) })),
    installedVersion: p.installedVersion ?? (() => readInstalledVersion()),
    machineBoot: p.machineBoot ?? (() => readMachineBoot()),
  };
}

/**
 * 이 장비의 현재 부팅. Linux 는 커널의 boot id 로 정확히 가리고, 다른 플랫폼은 `now - uptime`
 * 으로 구한 부팅 시각만 남긴다(machineRebootedSince 가 시계 오차를 감안해 비교한다).
 */
export function readMachineBoot(): MachineBoot {
  let id: string | null = null;
  if (process.platform === 'linux') {
    try {
      id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    } catch {
      id = null;
    }
  }
  let bootedAtMs = 0;
  try {
    const up = osUptime();
    if (Number.isFinite(up) && up > 0) bootedAtMs = Date.now() - up * 1000;
  } catch {
    bootedAtMs = 0;
  }
  return { id, bootedAtMs };
}

/**
 * 설치를 개시하기 전에 확보해야 하는 **검증된** 복귀 spec.
 *
 * 복귀 대상에도 provenance 게이트를 그대로 적용한다(정책 E — 이전 버전이라는
 * 이유의 예외는 없다). 판정을 여기서 미리 하는 이유는 Windows 헬퍼가 부모 종료
 * 뒤에 돌아 스스로 레지스트리 판정을 할 수 없기 때문이다 — 헬퍼 안에서 하려면
 * SLSA 판정기를 의존성 없는 템플릿 문자열에 복제해야 하고, 그러면 게이트가 두
 * 곳에 생겨 한쪽만 틀어질 수 있다.
 *
 * **계약**: 빈 문자열은 "검증된 복귀 대상을 확보하지 못했다"는 뜻이고, 호출자는
 * 그것을 받으면 **업데이트 개시 자체를 거부한다.** 되돌릴 수 없는 설치를
 * 강행하지 않는다는 뜻이다 — 이 함수는 판정만 하고, 거부는 호출자가 로그로
 * 남긴다. 유일한 예외는 명시적 opt-in(AWB_SELF_UPDATE_ALLOW_UNVERIFIED)이며,
 * 그때는 미검증 버전이라도 spec 을 돌려준다.
 */
export async function resolveVerifiedRollbackSpec(input: {
  previousVersion: string;
  verifyProvenance: (channel: string) => Promise<ProvenanceVerdict>;
  out: (msg: string) => void;
  bypassed?: boolean;
}): Promise<string> {
  const { previousVersion, out } = input;
  if (!/^\d+\.\d+\.\d+/.test(previousVersion)) return '';
  const verdict = await input.verifyProvenance(previousVersion);
  if (verdict.ok) {
    return `${MANAGER_PACKAGE_NAME}@${verdict.version ?? previousVersion}`;
  }
  const bypassed = input.bypassed ?? provenanceGateBypassed();
  if (bypassed) {
    out(
      `Self-update: ${PROVENANCE_BYPASS_ENV} set — allowing unverified rollback target ` +
        `v${previousVersion} (${verdict.reason})`,
    );
    return `${MANAGER_PACKAGE_NAME}@${previousVersion}`;
  }
  // 이 함수는 판정만 한다 — "그래서 어떻게 할 것인가"는 호출자가 정하고 로그로
  // 남긴다. 여기서 결말까지 적으면(예전의 "Installing anyway") 호출자가 거부로
  // 바뀌었을 때 운영 로그에 정반대 문장이 나란히 남는다.
  out(
    `Self-update: no verified rollback target for v${previousVersion} — ${verdict.reason}`,
  );
  return '';
}

export interface BootVerificationOutcome {
  kind: BootDecisionKind;
  /** 하트비트 1회 성공을 기다리는 상태로 들어갔는가 — main.ts 가 이때만
   *  검증 타이머를 건다. */
  armed: boolean;
  /** 복귀 설치를 걸고 재기동을 예약했는가. */
  willReExec: boolean;
  summary: string | null;
  /** 재기동 없이 디스크를 이전 버전으로 되돌려 놓았다(재기동 전 프로브가 새 빌드를 거른 경우). */
  restoredInPlace?: boolean;
  /** armed 일 때: 이 부팅이 하트비트를 기다릴 시간(ms). 앞선 중단 부팅이 쓴 시간을 뺀 값이다. */
  verifyWindowMs?: number;
  /** armed 일 때: 앞선 중단 부팅들이 하트비트 없이 돈 시간의 합(ms). */
  priorUnverifiedRunMs?: number;
}

/**
 * 이 프로세스가 건 부팅 확인. 의도된 중단을 **이 부팅에 대해서만** 기록하기 위해 둔다 — 기록
 * 파일만 보고 쓰면, 분리 자식 재기동에서 먼저 뜬 새 프로세스의 부팅을 내려가는 옛 프로세스가
 * 중단으로 적어 크래시를 가릴 수 있다.
 */
interface ArmedBoot {
  stateDir: string | undefined;
  targetVersion: string;
  attempt: number;
  startedAtMs: number;
  marked: boolean;
}
let _armedBoot: ArmedBoot | null = null;

/** 테스트 전용: 앞선 시험이 건 확인을 잊는다(한 프로세스에서 여러 부팅을 흉내 낼 때). */
export function _resetArmedBootForTests(): void {
  _armedBoot = null;
}

/**
 * 이 프로세스가 확인 중인 부팅이 하트비트 전에 **의도적으로** 끝난다고 기록한다 — 재시작 명령
 * (restart_manager·SIGUSR2·서비스 핸드백, runPlannedRestartHook 경유)이나 정지 신호
 * (SIGTERM·SIGINT — systemctl restart/stop, 장비 종료, watchArmedBootStops 경유). 다음 부팅은
 * 이 부팅을 크래시로 세지 않고 확인을 다시 건다.
 *
 * 한 부팅에 한 번만 센다(재시작 경로는 훅과 SIGTERM 을 모두 지난다). 하트비트가 이미 성공했거나,
 * 기록이 그새 새 설치·복귀로 바뀌었으면 아무것도 하지 않는다. 예외는 삼킨다 — 정지를 막지 않는다.
 */
export function markArmedBootInterrupted(cause: string, out: (msg: string) => void = log): boolean {
  const armed = _armedBoot;
  if (!armed || armed.marked) return false;
  armed.marked = true;
  try {
    const record = readBootVerificationRecord(armed.stateDir);
    if (
      !record ||
      record.phase !== 'awaiting_boot' ||
      record.targetVersion !== armed.targetVersion ||
      record.bootAttempts !== armed.attempt ||
      !hasUnexplainedBoot(record)
    ) {
      return false;
    }
    const nowMs = Date.now();
    const next = withInterruptedBoot(record, nowMs, cause, nowMs - armed.startedAtMs);
    writeBootVerificationRecord(next, armed.stateDir);
    out(
      `Self-update: boot ${armed.attempt} of v${armed.targetVersion} is ending by ${cause} before its first ` +
        `successful heartbeat — recorded, so the next boot verifies it again instead of rolling back ` +
        `(interruption ${next.interruptedBoots} of ${MAX_INTERRUPTED_BOOTS} allowed, ` +
        `${Math.round((next.unverifiedRunMs ?? 0) / 1000)}s of the ${Math.round(BOOT_VERIFY_TIMEOUT_MS / 60_000)}min window used)`,
    );
    return true;
  } catch (err: any) {
    out(`Self-update: could not record that this boot was interrupted on purpose: ${err?.message ?? err}`);
    return false;
  }
}

/**
 * 확인 중인 부팅의 정지 신호를 기록한다 — main.ts 가 확인을 건 직후에 부른다. systemctl
 * restart/stop 과 장비 종료는 서비스 관리자가 SIGTERM 을 보내는데, 그 정지는 매니저의 재시작
 * 경로를 지나지 않는다. 신호의 기본 동작(종료)은 main.ts 의 shutdown 처리기가 맡는다.
 *
 * 처리기 없이 끝나는 종료(SIGKILL, 크래시, Windows 의 재부팅)는 여기 닿지 않는다. 장비 재부팅은
 * 다음 부팅이 boot id·부팅 시각으로 따로 가린다(runBootVerification).
 */
export function watchArmedBootStops(out: (msg: string) => void = log): void {
  if (!_armedBoot) return;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      markArmedBootInterrupted(_pendingRestartReason ?? signal, out);
    });
  }
}

/**
 * 부팅 직후 판정 (ticket 23753dc7 — 정책 C·G).
 *
 * 이전 프로세스가 남긴 상태 파일과 "지금 실제로 돌고 있는 버전"만으로,
 * 방금 설치한 빌드가 정상 부팅했는지 판정하고 필요하면 복귀를 실행한다.
 * 매니저 부팅 경로에서 **일찍** 불려야 한다 — 나쁜 빌드가 죽기 전에 이 판정이
 * 돌아야 되돌릴 수 있기 때문이다.
 *
 * 안전 실패 방향: 어떤 예외도 부팅을 막지 않는다. 되돌리려던 장치가 매니저를
 * 못 뜨게 만드는 것이 이 티켓이 막으려는 상황보다 나쁘다.
 */
export async function runBootVerification(
  opts: SelfUpdateOpts = {},
): Promise<BootVerificationOutcome> {
  const out = opts.log ?? log;
  const none: BootVerificationOutcome = {
    kind: 'none',
    armed: false,
    willReExec: false,
    summary: null,
  };
  try {
    const current = readBundledVersion();
    let record = readBootVerificationRecord(opts.stateDir);
    const machine = resolvePorts(opts, out).machineBoot();
    // 확인 중이던 부팅이 기록 없이 끝났어도, 그 뒤에 장비가 다시 부팅됐다면 그것은 크래시가 아니라
    // 장비 재부팅이다(Windows 는 재부팅 때 처리기 없이 끝낸다). 판정 전에 그 부팅을 중단으로 센다 —
    // 얼마나 돌았는지는 모르므로 시간 예산에는 넣지 않고, 횟수 상한만 적용된다.
    if (
      record &&
      record.phase === 'awaiting_boot' &&
      record.targetVersion === current &&
      hasUnexplainedBoot(record) &&
      machineRebootedSince(record, machine)
    ) {
      record = withInterruptedBoot(record, Date.now(), 'machine reboot', 0);
      writeBootVerificationRecord(record, opts.stateDir);
      out(
        `Self-update: the machine rebooted after boot ${record.bootAttempts} of v${current} started — ` +
          `counting that boot as interrupted, not failed`,
      );
    }
    const decision = evaluateBootVerification({ record, currentVersion: current });
    if (decision.summary) out(`Self-update: ${decision.summary}`);
    const done = (kind: BootDecisionKind): BootVerificationOutcome => ({
      kind,
      armed: false,
      willReExec: false,
      summary: decision.summary,
    });

    switch (decision.kind) {
      case 'none':
        return { ...none, summary: decision.summary };

      case 'stale':
        clearBootVerificationRecord(opts.stateDir);
        return done('stale');

      case 'arm':
      case 'rearm': {
        // 이 부팅을 세어 둔다. 새 빌드가 하트비트 1회 성공 전에 기록 없이 죽으면 다음 부팅이
        // "중단으로 세지 않은 부팅"(hasUnexplainedBoot)을 보고 복귀로 간다 — 부팅 실패에 재시도가
        // 없다는 정책 G 가 이 카운터로 성립한다. 의도된 재시작·정지는 markArmedBootInterrupted 가
        // 이 부팅을 중단으로 적어 둔다.
        const nowMs = Date.now();
        const armedRecord = withBootAttempt(record!, nowMs, machine.id);
        writeBootVerificationRecord(armedRecord, opts.stateDir);
        _armedBoot = {
          stateDir: opts.stateDir,
          targetVersion: armedRecord.targetVersion,
          attempt: armedRecord.bootAttempts,
          startedAtMs: nowMs,
          marked: false,
        };
        return {
          kind: decision.kind,
          armed: true,
          willReExec: false,
          summary: decision.summary,
          verifyWindowMs: bootVerifyWindowMs(armedRecord),
          priorUnverifiedRunMs: armedRecord.unverifiedRunMs ?? 0,
        };
      }

      case 'install_failed': {
        const failed = withInstallFailure(
          record!,
          Date.now(),
          `install of v${record!.targetVersion} did not take effect (previous build came back)`,
        );
        writeBootVerificationRecord(failed, opts.stateDir);
        out(`Self-update: ${failed.reason}`);
        return done('install_failed');
      }

      case 'pin_only':
      case 'rollback_landed':
      case 'rollback_failed':
        pinRolledBackVersion(
          out,
          opts,
          decision.rollbackToVersion!,
          record!.targetVersion,
          decision.kind === 'rollback_failed'
            ? `rollback install failed ${record!.rollbackAttempts} time(s)`
            : `boot verification failed for v${record!.targetVersion}`,
        );
        clearBootVerificationRecord(opts.stateDir);
        return done(decision.kind);

      case 'rollback':
        return await runRollbackInstall(opts, out, record!, decision.summary);

      default:
        return { ...none, summary: decision.summary };
    }
  } catch (err: any) {
    out(`Self-update: boot verification failed to run: ${err?.stack || err?.message || err}`);
    return none;
  }
}

/**
 * 채널을 되돌린 버전으로 핀한다. 핀은 **복귀 설치보다 먼저** 걸어야 한다 —
 * 설치가 실패해도 다음 tick 이 같은 불량 버전을 다시 집으면 안 되기 때문이다
 * (완료 기준 2: 루프 부재).
 */
function pinRolledBackVersion(
  out: (msg: string) => void,
  opts: SelfUpdateOpts,
  version: string,
  badVersion: string,
  reason: string,
): void {
  const pin = { version, badVersion, reason: `${reason} (bad build v${badVersion})`, pinnedAtMs: Date.now() };
  writeUpdatePin(pin, opts.stateDir);
  // 같은 설치본을 쓰는 다른 매니저도 이 버전을 다시 집지 않게 — 설치본은 하나다.
  const { installDir } = resolveSharedDirs(opts);
  if (installDir) {
    try {
      writeUpdatePin(pin, installDir);
    } catch (err: any) {
      out(`Self-update: could not share the pin with other managers on this machine: ${err?.message ?? err}`);
    }
    // 이 버전을 검증 중이라는 표시는 끝났다 — 기다리던 쪽이 되돌려진 디스크를 따라 판단한다.
    const marker = readHostVerify(installDir);
    if (marker?.version === badVersion) clearHostVerify(installDir);
  }
  out(
    `Self-update: v${badVersion} will be skipped automatically (${reason}) — ` +
      `newer versions are unaffected; delete ${updatePinPath(opts.stateDir)} to retry it (operator only).`,
  );
}

/**
 * 복귀 설치 — 기록해 둔 이전 버전을 다시 설치하고 재기동한다.
 *
 * 정책 E: 되돌린 버전에도 provenance 게이트를 **그대로** 적용한다. 이전 버전은
 * 한 번 설치됐던 것이니 안전하다는 추론은 성립하지 않는다 — 그 사이 레지스트리의
 * 해당 버전이 교체됐을 수 있고, 예외를 한 번 열면 그 경로가 곧 우회로가 된다.
 */
async function runRollbackInstall(
  opts: SelfUpdateOpts,
  out: (msg: string) => void,
  record: BootVerificationRecord,
  summary: string | null,
  /** `restartAfter:false` 는 "이 프로세스가 이미 되돌릴 대상 버전을 돌고 있다"는
   *  뜻이다(재기동 전 프로브가 새 빌드를 거른 경우). 그때 재기동은 얻는 것 없이
   *  위험만 더한다 — 디스크는 방금 이전 버전으로 되돌렸고 메모리도 이미 그것이다. */
  behavior: {
    restartAfter?: boolean;
    /** 호출자가 이미 공유 설치 잠금을 쥐고 있다(설치 직후 프로브 실패) — 다시 쥐지 않는다. */
    sharedLockHeld?: boolean;
  } = {},
): Promise<BootVerificationOutcome> {
  const restartAfter = behavior.restartAfter !== false;
  const ports = resolvePorts(opts, out);
  const target = record.previousVersion;

  // 1. 핀부터. 복귀 설치가 실패하더라도 불량 버전으로 되돌아가지 않는다.
  pinRolledBackVersion(
    out,
    opts,
    target,
    record.targetVersion,
    `boot verification failed for v${record.targetVersion}`,
  );

  // 2. 시도 카운터를 올려 영속화한다(무한 복귀 방지).
  writeBootVerificationRecord(
    withRollbackAttempt(
      record,
      Date.now(),
      `rolling back to v${target} after boot verification failure`,
    ),
    opts.stateDir,
  );

  const stop = (msg: string): BootVerificationOutcome => {
    out(`Self-update: ${msg}`);
    return { kind: 'rollback', armed: false, willReExec: false, summary: msg };
  };

  if (opts.noReExec) {
    return stop(`rollback to v${target}: install + restart skipped (noReExec)`);
  }
  const npm = await ports.npmRoot();
  if (npm.problem) {
    return stop(
      `rollback to v${target} not possible: ${npm.problem.detail}. ` +
        `v${record.targetVersion} stays pinned; to go back by hand run npm install -g ${MANAGER_PACKAGE_NAME}@${target}`,
    );
  }

  // 3. provenance 게이트 — 정책 E, 이전 버전이라는 이유의 예외는 없다.
  const verdict = await ports.verifyProvenance(target);
  if (!verdict.ok && !provenanceGateBypassed()) {
    return stop(`rollback to v${target} refused: ${verdict.reason}`);
  }
  const installSpec = `${MANAGER_PACKAGE_NAME}@${verdict.ok && verdict.version ? verdict.version : target}`;

  // 4. 설치 + 재기동. 플랫폼 분기는 정상 경로와 같은 이유로 갈린다:
  //    POSIX 는 인-프로세스 설치 후 재기동, Windows 는 종료 후 헬퍼가 설치한다.
  if (process.platform !== 'win32') {
    let releaseShared: () => void = () => {};
    if (!behavior.sharedLockHeld) {
      try {
        releaseShared = await lockSharedInstall(resolveSharedDirs(opts).hostDir, out);
      } catch (err: any) {
        return stop(`rollback to v${target} postponed: ${err?.message ?? err}`);
      }
    }
    let installed: { ok: boolean; detail: string };
    try {
      installed = await ports.install(installSpec);
    } finally {
      releaseShared();
    }
    if (!installed.ok) {
      // 매니저는 계속 돌고 있다(완료 기준 7). 핀도 그대로라 자동 경로가 불량
      // 버전으로 되돌아가지 않는다.
      if (!restartAfter) {
        // 프로브가 새 빌드를 걸러 여기까지 왔다면 디스크에는 아직 그 불량
        // 빌드가 있고 메모리에만 멀쩡한 이전 빌드가 있다. 다음 재시작이
        // 진입점부터 죽는다는 뜻이라, 운영자가 손으로 되돌려야 한다.
        out(
          `Self-update: MANUAL ACTION REQUIRED — the installed build v${record.targetVersion} ` +
            `cannot start and rolling back to v${target} failed. This process still runs v${target} ` +
            `from memory, but the next restart will load the broken build. ` +
            `Run: npm install -g ${installSpec}`,
        );
      }
      return stop(`rollback install of ${installSpec} failed: ${installed.detail}`);
    }
    if (!restartAfter) {
      // 디스크와 메모리가 다시 같은 버전이다. 재기동할 이유가 없다.
      const msg = `rolled back to ${installSpec} in place — no restart needed (already running v${target})`;
      out(`Self-update: ${msg}`);
      return { kind: 'rollback', armed: false, willReExec: false, summary: summary ?? msg, restoredInPlace: true };
    }
    out(`Self-update: rolled back to ${installSpec}; restarting manager`);
    scheduleRollbackRestart(out, () => ports.restart(), !opts.ports?.restart);
    return {
      kind: 'rollback',
      armed: false,
      willReExec: true,
      summary: summary ?? `rolled back to ${installSpec}`,
    };
  }

  let helperPath: string;
  try {
    helperPath = writeNpmGlobalUpdater(out);
  } catch (err: any) {
    return stop(`rollback to v${target} failed: could not stage updater helper: ${err?.message ?? err}`);
  }
  const baseArgs = (process.argv.slice(2) || []).filter((a) => a !== '--force' && a !== '-f');
  try {
    const child = spawn(
      process.execPath,
      // 이미 복귀 중이므로 헬퍼의 프로브·재복귀는 끄고(빈 문자열) 핀도 위에서
      // 이미 썼다 — 여기서 또 되돌릴 대상은 없다.
      [
        helperPath,
        String(process.pid),
        installSpec,
        '',
        '',
        '',
        '',
        resolveSharedDirs(opts).hostDir ? hostLockPath(resolveSharedDirs(opts).hostDir!, managerInstallLockName()) : '',
        '',
        (() => {
          const sup = detectServiceSupervision();
          return sup ? JSON.stringify(sup.relaunch) : '';
        })(),
        process.execPath,
        process.argv[1] || '',
        ...baseArgs,
      ],
      { detached: true, stdio: 'ignore', cwd: tmpdir(), env: process.env, shell: false, windowsHide: true },
    );
    child.unref();
  } catch (err: any) {
    return stop(`rollback to v${target} failed: could not spawn updater helper: ${err?.message ?? err}`);
  }
  out(`Self-update: rollback to ${installSpec} scheduled — detached helper installs it after exit`);
  scheduleRollbackRestart(
    out,
    () => {
      try {
        shutdownForNpmGlobalUpdate(out);
      } catch (err: any) {
        out(`Self-update: shutdown for rollback failed: ${err?.stack || err?.message || err}`);
      }
    },
    // POSIX 분기와 같은 규칙 — 재기동 포트가 주입됐으면 프로세스 수명은 호출부 몫.
    !opts.ports?.restart,
  );
  return {
    kind: 'rollback',
    armed: false,
    willReExec: true,
    summary: summary ?? `rollback to ${installSpec} scheduled`,
  };
}

/**
 * 복귀 뒤 재기동 예약.
 *
 * 정상 업데이트 경로와 달리 타이머를 **unref 하지 않는다.** 복귀는 부팅 직후에
 * 실행될 수 있는데, 그 시점에는 이벤트 루프를 붙잡는 핸들(SSE·세션·하트비트)이
 * 아직 하나도 없다. unref 타이머로 예약하면 재기동이 발화하기도 전에 프로세스가
 * 그냥 끝나고, systemd 는 `Restart=on-failure` 라 정상 종료(exit 0)를 재시작
 * 대상으로 보지 않는다 — 되돌리기는 성공했는데 운영자는 매니저 없는 상태로
 * 남는다(완료 기준 7 위반). reExecManager 안의 SIGTERM 예약도 같은 이유로 unref
 * 이므로 ref 된 최후 보루를 함께 건다.
 */
function scheduleRollbackRestart(
  out: (msg: string) => void,
  restart: () => void,
  /** 재기동 포트가 주입된 호출(테스트)에서는 프로세스 수명을 호출부가 소유하므로
   *  백스톱을 걸지 않는다. 프로덕션 경로는 항상 건다. */
  armBackstop = true,
): void {
  _lastReExecScheduled = true;
  _pendingRestartReason = 'self_update_restart';
  setTimeout(restart, 1500);
  if (!armBackstop) return;
  setTimeout(() => {
    out('Self-update: rollback restart backstop — exiting non-zero so the supervisor respawns');
    process.exit(1);
  }, ROLLBACK_RESTART_BACKSTOP_MS);
}

/**
 * 테스트 전용 탈출구: 실제 npm 설치 없이 복귀 재기동 예약만 구동한다.
 * 검증 대상은 "예약이 이벤트 루프를 붙잡는가" 하나다 — unref 타이머로 돌아가면
 * 부팅 직후 호출에서 콜백이 발화하기 전에 프로세스가 조용히 끝난다.
 */
export function _scheduleRollbackRestartForTests(restart: () => void): void {
  scheduleRollbackRestart(() => {}, restart);
}

/**
 * 하트비트가 1회 성공했다 — 부팅 검증 성공. 상태 기록을 지운다.
 *
 * **핀은 건드리지 않는다.** 성공한 부팅과 이미 걸린 핀은 별개 사실이고, 핀
 * 해제는 사람만 한다(정책 G). 여러 번 불려도 안전하다.
 */
export function markBootVerified(opts: SelfUpdateOpts = {}): boolean {
  const out = opts.log ?? log;
  clearRefutedUpdateFailures(opts);
  const record = readBootVerificationRecord(opts.stateDir);
  if (!record) return false;
  if (record.phase !== 'awaiting_boot' && record.phase !== 'installing') return false;
  clearBootVerificationRecord(opts.stateDir);
  // 확인이 끝났다 — 이후의 재시작·정지는 기록할 것이 없다.
  _armedBoot = null;
  const interrupted = record.interruptedBoots ?? 0;
  out(
    `Self-update: boot verification passed for v${record.targetVersion} (heartbeat succeeded` +
      (interrupted > 0 ? ` on boot ${record.bootAttempts}, after ${interrupted} interrupted boot(s))` : ')'),
  );
  return true;
}

/**
 * 하트비트가 성공했다 = 지금 버전은 부팅하고 서버와 이야기한다. 그 사실이 반증하는 실패 기록을
 * 지운다:
 *   - 지금 버전(또는 그보다 옛 버전)을 가리키는 핀 — 자기 홈과 공유 상태 양쪽. 핀은 "그 버전을
 *     다시 설치하지 말라" 인데 그 버전이 멀쩡히 돈다(PC.VX: v1.6.338 을 돌리며 "v1.6.338
 *     skipped" 를 보였다). 나쁜 빌드는 하트비트에 닿지 못하므로 복귀 루프를 만들지 않는다.
 *   - 지금 버전에 대한 설치 실패/차단 기록 — 설치는 결국 반영됐다.
 *   - 같은 설치본의 검증 대기 표시 — 이 버전이면 "검증됨" 으로. 기다리던 다른 매니저가 따라온다.
 * 여러 번 불려도 안전하다.
 */
export function clearRefutedUpdateFailures(opts: SelfUpdateOpts = {}): void {
  const out = opts.log ?? log;
  const running = getRunningVersion();
  if (!/^\d+\.\d+\.\d+/.test(running) || running === '0.0.0') return;
  const { installDir } = resolveSharedDirs(opts);
  try {
    const refuted = (pin: UpdatePinRecord | null): boolean =>
      Boolean(pin?.badVersion && /^\d+\.\d+\.\d+/.test(pin.badVersion) && compareSemver(pin.badVersion, running) <= 0);
    for (const dir of [opts.stateDir ?? AGENT_MANAGER_HOME, ...(installDir ? [installDir] : [])]) {
      const pin = readUpdatePin(dir);
      if (!refuted(pin)) continue;
      if (clearRefutedUpdatePin(dir, pin!.badVersion)) {
        out(
          `Self-update: cleared the pin against v${pin!.badVersion} (${updatePinPath(dir)}) — ` +
            `v${running} is running and its heartbeat succeeded, so that failure no longer applies`,
        );
      }
    }
    const record = readBootVerificationRecord(opts.stateDir);
    if (
      record &&
      (record.phase === 'install_failed' || record.phase === 'install_blocked') &&
      compareSemver(record.targetVersion, running) <= 0
    ) {
      clearBootVerificationRecord(opts.stateDir);
      out(`Self-update: cleared the ${record.phase} record for v${record.targetVersion} — v${running} is running`);
    }
    const marker = readHostVerify(installDir);
    if (marker && marker.version === running && marker.phase === 'verifying') {
      writeHostVerify(installDir, { version: running, previous_version: marker.previous_version, phase: 'verified' });
      out(`Self-update: shared install v${running} verified (other managers on this machine can follow it)`);
    }
    clearFollowAttempts(opts.stateDir ?? AGENT_MANAGER_HOME, running);
  } catch (err: any) {
    out(`Self-update: could not clear refuted update failures: ${err?.message ?? err}`);
  }
}

/**
 * 무장된 부팅 검증의 상한 판정 — main.ts 가 건 타이머가 이 함수를 부른다.
 * 하트비트 1회 성공 없이 상한을 넘기면 복귀를 실행한다(evaluateBootProbe 가
 * 순수 판정이고 여기서는 그 결과만 집행한다).
 */
export async function runBootVerificationTimeout(
  opts: SelfUpdateOpts & {
    elapsedMs?: number;
    timeoutMs?: number;
    /** 이 프로세스가 애초에 하트비트를 보낼 수 있는 상태인가. 페어링 전
     *  (agent.json 에 agent_id 없음)이면 InstanceHeartbeat 는 POST 자체를 하지
     *  않으므로, 하트비트 부재를 부팅 실패의 증거로 쓸 수 없다. 생략하면 true. */
    heartbeatEnabled?: boolean;
  } = {},
): Promise<BootVerificationOutcome> {
  const timeoutMs = opts.timeoutMs ?? BOOT_VERIFY_TIMEOUT_MS;
  const elapsedMs = opts.elapsedMs ?? timeoutMs;
  const record = readBootVerificationRecord(opts.stateDir);
  if (opts.heartbeatEnabled === false) {
    // 판정 기준(하트비트 1회 성공)을 적용할 수 없는 호스트다. 멀쩡한 빌드를
    // 되돌리지 않되, 기록도 남기지 않는다 — 남겨두면 나중에 무관한 재시작이
    // 이 기록을 부팅 실패로 읽어 그제서야 복귀가 튀어나온다.
    if (record) {
      (opts.log ?? log)(
        `Self-update: cannot verify boot of v${record.targetVersion} — this manager is not paired, ` +
          `so no heartbeat is ever sent; discarding the record without rolling back`,
      );
      clearBootVerificationRecord(opts.stateDir);
    }
    return { kind: 'none', armed: false, willReExec: false, summary: null };
  }
  const heartbeatOk = !record || (record.phase !== 'awaiting_boot' && record.phase !== 'installing');
  const probe = evaluateBootProbe({ heartbeatOk, elapsedMs, timeoutMs });
  if (probe !== 'failed') {
    return { kind: 'none', armed: probe === 'waiting', willReExec: false, summary: null };
  }
  const out = opts.log ?? log;
  // elapsedMs 는 main.ts 가 앞선 중단 부팅의 시간까지 더해 넘긴다 — 재시작이 확인 시간을 늘리지 못한다.
  const summary =
    `boot verification timed out for v${record!.targetVersion} after ` +
    `${Math.round(elapsedMs / 60_000)}min with no successful heartbeat` +
    (record!.bootAttempts > 1 ? ` across ${record!.bootAttempts} boot(s)` : '') +
    ` — rolling back to v${record!.previousVersion} and pinning it`;
  out(`Self-update: ${summary}`);
  return await runRollbackInstall(opts, out, record!, summary);
}

/**
 * Trigger a clean shutdown so the detached npm-global updater can reinstall +
 * relaunch. Unlike reExecManager() we do NOT spawn a replacement here — the
 * helper owns the relaunch AFTER `npm install -g` finishes. We just tear down
 * sessions (SIGTERM self) and exit; the helper is waiting on our pid. A backstop
 * force-exit fires well inside the helper's 60s wait window so a hung SIGTERM
 * handler can't strand the update.
 */
function shutdownForNpmGlobalUpdate(out: (msg: string) => void): void {
  out('Self-update: shutting down so the npm-global updater can reinstall + restart');
  runPlannedRestartHook(out);
  setTimeout(() => {
    terminateSelfGracefully();
    setTimeout(() => process.exit(0), 25_000).unref?.();
  }, 250).unref?.();
}

/**
 * 정상 종료 경로(main.ts 의 SIGTERM 처리기)를 태워 스스로 내려간다.
 *
 * Windows 에서 `process.kill(self, 'SIGTERM')` 은 시그널이 아니라 TerminateProcess 다 — 처리기가
 * 하나도 돌지 않고(세션·CLI 자식 정리, 락 해제 없음) 종료 코드 1 로 끝난다. 종료 코드 1 은 예약
 * 작업의 RestartOnFailure 를 깨워, 업데이터가 설치하는 도중에 작업이 매니저를 다시 띄웠다. 그래서
 * Windows 에서는 처리기를 직접 부른다(`process.emit`) — 정리를 마치고 0 으로 끝난다. 재기동은
 * 업데이터/재기동 헬퍼가 서비스로 한다.
 */
function terminateSelfGracefully(): void {
  if (process.platform === 'win32' && process.listenerCount('SIGTERM') > 0) {
    process.emit('SIGTERM', 'SIGTERM');
    return;
  }
  try {
    process.kill(process.pid, 'SIGTERM');
  } catch {
    process.exit(0);
  }
}

/**
 * Re-exec the running manager in place — no git pull, no install, no build.
 * Used by the `restart_manager` SSE command (and a future `awb-agent-manager
 * restart` CLI sub-command) when an operator wants a clean process bounce
 * without pulling new source.
 *
 * Shares the same `selfUpdateInFlight` mutex as `runSelfUpdate` so a restart
 * racing an in-flight update doesn't double-schedule the re-exec timer or
 * fight over the agent lockfile. Same 1.5s tail as the update path so the
 * caller can finish its ack POST + log line before the parent exits.
 */
export async function restartManager(opts: SelfUpdateOpts = {}): Promise<SelfUpdateResult> {
  const out = opts.log ?? log;
  if (selfUpdateInFlight) {
    const summary = 'restart_manager skipped: self-update / restart already in flight';
    out(`Restart: ${summary}`);
    return { changed: false, summary };
  }
  selfUpdateInFlight = true;
  try {
    const running = getRunningVersion();
    const installed = readInstalledVersion();
    const version = restartRequiredFor(running, installed)
      ? `running v${running} → installed v${installed}`
      : `v${running}`;
    if (opts.noReExec) {
      const summary = `restart_manager: re-exec skipped (${version})`;
      out(`Restart: ${summary}`);
      return { changed: true, summary, willReExec: false };
    }
    const summary = `restart_manager: re-execing manager (${version}) in place`;
    out(`Restart: ${summary}`);
    _lastReExecScheduled = true;
    setTimeout(() => {
      try {
        reExecManager(out);
      } catch (err: any) {
        out(`Restart: re-exec failed: ${err?.stack || err?.message || err}`);
      }
    }, 1500).unref?.();
    return { changed: true, summary, willReExec: true };
  } finally {
    // Same release rule as runSelfUpdate: keep the flag set across the
    // 1.5s grace window so a second restart_manager arriving in that
    // gap can't race the re-exec we just scheduled.
    if (!_lastReExecScheduled) {
      selfUpdateInFlight = false;
    }
    _lastReExecScheduled = false;
  }
}

/**
 * True when the running process was launched by a systemd unit. systemd v232+
 * always sets INVOCATION_ID for unit-started processes; JOURNAL_STREAM is the
 * older fallback. Either one is sufficient — both being absent means we're
 * running outside systemd (Windows, raw bash, macOS launchd, …).
 *
 * We don't trust /proc/1/comm because user-session managers can run under a
 * non-systemd init, and we don't trust NOTIFY_SOCKET because Type=simple units
 * (ours) don't get one.
 */
function isManagedBySystemd(): boolean {
  return detectSupervisor() === 'systemd';
}

/**
 * 업데이터 → 예약 작업 인계 표식 (`$AWB_AGENT_MANAGER_HOME/update-handoff.json`).
 *
 * 배경(ralf 2026-10-03): 업데이터가 detached 자식을 직접 띄우면 그 프로세스는 예약
 * 작업의 감시 밖이라, 부팅 실패로 죽어도 RestartOnFailure 가 동작하지 않고 장시간
 * 다운됐다. 예약 작업이 있으면 인계를 `schtasks /Run` 으로 넘겨 새 매니저가 태스크
 * 감시 안에서 태어나게 한다 — 죽으면 1분 간격으로 다시 뜬다.
 */
export const UPDATE_HANDOFF_FILENAME = 'update-handoff.json';

export interface UpdateHandoff {
  /** 방금 설치된 버전 — 이 버전의 부팅만 이 표식을 소비한다. */
  version: string;
  /** 인계를 넘기는 쪽(구 매니저) pid — 죽음을 확인하고 락을 회수한다. */
  pid: number;
  at: string;
}

export function updateHandoffPath(dir: string = AGENT_MANAGER_HOME): string {
  return join(dir, UPDATE_HANDOFF_FILENAME);
}

export function writeUpdateHandoff(dir: string, handoff: UpdateHandoff): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* home 은 이미 있다 — 없어도 아래 쓰기에서 드러난다 */
  }
  writeFileSync(updateHandoffPath(dir), JSON.stringify(handoff), 'utf8');
}

export function removeUpdateHandoff(dir: string): void {
  try {
    unlinkSync(updateHandoffPath(dir));
  } catch {
    /* 없으면 할 일 없음 */
  }
}

/**
 * 업데이터 → 예약 작업 인계 표식 (`$AWB_AGENT_MANAGER_HOME/update-handoff.json`).
 *
 * 배경(ralf 2026-10-03): 업데이터가 detached 자식을 직접 띄우면 그 프로세스는 예약
 * 작업의 감시 밖이라, 부팅 실패로 죽어도 RestartOnFailure 가 동작하지 않고 장시간
 * 다운됐다. 예약 작업이 있으면 인계를 `schtasks /Run` 으로 넘겨 새 매니저가 태스크
 * 감시 안에서 태어나게 한다 — 죽으면 1분 간격으로 다시 뜬다.
 */
export type ConsumeHandoffResult = 'none' | 'stale' | 'ready' | 'timeout';

/**
 * 부팅 진입 시 인계 표식을 소비한다. 구 매니저가 죽을 때까지 기다렸다가(락 해제를
 * 전제로 하므로 강제 인수 없이 정상 회수된다) 진행한다. 기다려도 안 죽으면 표식을
 * 버리고 정상 획득으로 간다 — 살아 있는 owner 면 EAGENTLOCKED 로 빨리 실패하고
 * 예약 작업이 1분 뒤 다시 띄운다.
 */
export async function consumeUpdateHandoff(opts: {
  dir?: string;
  version: string;
  pollMs?: number;
  timeoutMs?: number;
}): Promise<ConsumeHandoffResult> {
  const path = updateHandoffPath(opts.dir ?? AGENT_MANAGER_HOME);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return 'none';
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    removeUpdateHandoff(opts.dir ?? AGENT_MANAGER_HOME);
    return 'stale';
  }
  if (!parsed || typeof parsed.version !== 'string' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
    removeUpdateHandoff(opts.dir ?? AGENT_MANAGER_HOME);
    return 'stale';
  }
  if (parsed.version !== opts.version) {
    removeUpdateHandoff(opts.dir ?? AGENT_MANAGER_HOME);
    return 'stale';
  }
  const pollMs = opts.pollMs ?? 1000;
  const deadline = Date.now() + (opts.timeoutMs ?? 75_000);
  while (isPidAlive(parsed.pid)) {
    if (Date.now() >= deadline) {
      removeUpdateHandoff(opts.dir ?? AGENT_MANAGER_HOME);
      return 'timeout';
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  removeUpdateHandoff(opts.dir ?? AGENT_MANAGER_HOME);
  return 'ready';
}

/** 이 홈의 예약 작업(이름은 홈마다 다르다 — service-install.ts)이 등록돼 있는가(Windows). */
export function windowsScheduledTaskExists(taskName: string = WINDOWS_TASK_NAME): boolean {
  if (process.platform !== 'win32') return false;
  try {
    const r = spawnSync('schtasks', ['/Query', '/TN', taskName], { stdio: 'ignore', windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

export type ReexecStrategy = 'systemd' | 'task' | 'launchd' | 'detached';

/**
 * 재기동 경로 판정 — 순수 함수라 매트릭스 테스트가 쉽다. `taskExists` / `launchdJob` 은 **이 홈의**
 * 서비스가 있는가다(service-supervision.ts 가 소유를 확인한다).
 */
export function resolveReexecStrategy(opts: {
  systemdManaged: boolean;
  platform?: NodeJS.Platform;
  taskExists?: boolean;
  launchdJob?: boolean;
}): ReexecStrategy {
  const platform = opts.platform ?? process.platform;
  if (opts.systemdManaged) return 'systemd';
  if (platform === 'win32' && opts.taskExists) return 'task';
  if (platform === 'darwin' && opts.launchdJob) return 'launchd';
  return 'detached';
}

/**
 * Re-exec the manager so the just-built dist/main.js takes over.
 *
 * Three strategies depending on the supervisor:
 *
 * 1. **systemd**(Linux + `.service` 유닛): 부모 프로세스가 exit 1로 종료되면
 *    유닛의 `Restart=on-failure`가 새 프로세스를 띄운다(0이 아닌 exit가 바로
 *    그 트리거 조건이다). 여기서 분리된(detached) 자식 프로세스를 직접
 *    spawn하면 안 된다 — systemd의 기본 `KillMode=control-group`이 부모가
 *    죽을 때 새로 띄운 자식까지 같은 cgroup teardown에 휩쓸어 가버려,
 *    방금 띄운 그 프로세스를 그대로 죽여버리기 때문이다.
 *    Symptom: `update_manager` SSE command lands, build succeeds, parent
 *    exits, child appears for a moment in `ps`, then the entire unit goes
 *    inactive(dead) and the operator's Update button vanishes with no
 *    replacement process.
 *
  * 2. **Windows 예약 작업**(`awb-agent-manager` 태스크가 있을 때): 인계 표식을
  *    쓰고 `schtasks /Run` 으로 태스크를 깨운 뒤 스스로 SIGTERM 종료한다. 새 매니저는
  *    태스크가 띄우므로 감시 안에서 태어나 — 부팅 실패로 죽어도 1분 간격으로 다시
  *    뜬다(detached 자식은 감시 밖이라 이게 안 됐다). 표식 버전과 맞는 부팅만 표식을
  *    소비하고, 구 매니저가 죽을 때까지 최대 75초 기다렸다가 락을 정상 회수한다.
  *    `/Run` 이 실패하면 아래 detached 로 떨어진다.
  *
  * 3. **everything else** (task 없는 Windows, raw bash, macOS launchd, npm-global
  *    install): spawn a detached child with --force and SIGTERM-self. No
  *    cgroup means the child outlives the parent's exit; the --force lets the
  *    child take over the agent lockfile without a 60s wait.
  */
function reExecManager(out: (msg: string) => void): void {
  runPlannedRestartHook(out);
  if (isManagedBySystemd()) {
    out('Self-update: re-exec via systemd (Restart=on-failure → exit 1)');
    // We trigger the SIGTERM shutdown handler so chat / ticket sessions get
    // cleaned up, but we MUST set _systemdReExecPending first so the handler's
    // final `process.exit(...)` picks exit code 1 instead of 0.
    // Restart=on-failure에서는 정상 exit(0)이면 재기동되지 않는다 — 실제로
    // systemd가 재시작하게 만드는 것은 exit 1이며, 이는 동시에 유닛이 왜
    // 재시작됐는지(크래시나 운영자의 정지가 아니라 재기동을 위한 것이라는
    // 점)를 journald 기록에도 정직하게 남긴다.
    _systemdReExecPending = true;
    setTimeout(() => {
      try {
        process.kill(process.pid, 'SIGTERM');
      } catch {
        process.exit(1);
      }
      // Backup: if the SIGTERM handler hangs (subagent stop stuck, lockfile
      // release timeout, …), force exit(1) after the shutdown grace window
      // so we still respawn instead of holding the unit in a half-dead state.
      setTimeout(() => process.exit(1), 30_000).unref?.();
    }, 250).unref?.();
    return;
  }

  // 이 홈의 서비스(launchd 작업 · 예약 작업)가 있으면 새 프로세스는 그 서비스가 띄운다. 이
  // 프로세스가 그 서비스의 인스턴스면 살아 있는 동안 다시 실행할 수 없으므로(IgnoreNew · launchd 의
  // 단일 인스턴스), 작은 헬퍼가 이 pid 가 끝나기를 기다렸다가 서비스를 깨운다. 분리 자식으로
  // 직접 띄우면 서비스 밖이라 서비스가 따로 띄운 프로세스가 락에 막혀 exit 2 를 반복했다.
  // 예전에는 예약 작업 이름이 홈과 무관하게 하나라 다른 홈의 작업을 깨웠다(PC.VX 10-31: 그
  // 때문에 이 매니저가 약 50시간 내려가 있었다).
  const supervision = detectServiceSupervision();
  const strategy = resolveReexecStrategy({
    systemdManaged: false,
    taskExists: supervision?.kind === 'task',
    launchdJob: supervision?.kind === 'launchd',
  });
  if (supervision && (strategy === 'task' || strategy === 'launchd')) {
    if (spawnServiceRelaunchHelper(out, supervision)) {
      out(
        `Self-update: restart via ${supervision.kind === 'task' ? 'scheduled task' : 'launchd job'} ` +
          `${supervision.name} — exiting so it starts the new process`,
      );
      setTimeout(() => terminateSelfGracefully(), 250).unref?.();
      setTimeout(() => process.exit(0), 30_000).unref?.();
      return;
    }
    out('Self-update: could not stage the service relaunch helper — falling back to detached re-exec');
  }

  const execPath = process.execPath;
  const scriptPath = process.argv[1];
  // Strip any pre-existing --force / -f from the original argv so we
  // don't accumulate duplicates across self-updates. The new --force is
  // appended back at the tail.
  const baseArgs = (process.argv.slice(2) || []).filter((a) => a !== '--force' && a !== '-f');
  const childArgs = [scriptPath, ...baseArgs, '--force'];
  out(`Self-update: re-exec ${execPath} ${childArgs.join(' ')}`);
  const child = spawn(execPath, childArgs, {
    detached: true,
    stdio: 'ignore',
    cwd: process.cwd(),
    env: process.env,
    // shell:false everywhere — process.execPath is the absolute node binary,
    // no PATH lookup needed and no .cmd shim involved.
    shell: false,
    windowsHide: true,
  });
  child.unref();
  // Trigger main.ts's shutdown handler (chat/ticket session SIGTERM,
  // monitor stop, lockfile release) BEFORE the parent exits. Previously
  // this was `process.exit(0)`, which short-circuited the SIGTERM handler
  // entirely — every running chat-session / ticket-session CLI child
  // survived re-exec as a detached + unref'd orphan that the new manager
  // could no longer find (in-memory `_sessions` empty after re-exec;
  // orphan-cleanup misses chat-sessions because they reuse the agent's
  // persistent mcp-config and write no .pid sidecar). The net effect was
  // that an `update_manager` carrying a server-side fix would re-exec
  // into a v-new manager while v-old chat-session children kept talking
  // to the server with whatever MCP / credential snapshot they captured
  // at spawn time. Asking the platform's SIGTERM handler to do the
  // cleanup is the cheap, well-tested path.
  //
  // Windows note: Node's libuv emits a synthetic 'SIGTERM' from
  // process.kill(pid, 'SIGTERM') in-process; it never reaches the
  // platform's console-control-event mechanism so we don't need
  // CTRL_BREAK_EVENT magic here.
  setTimeout(() => terminateSelfGracefully(), 250).unref?.();
}

/**
 * 서비스 재기동 헬퍼를 띄운다 — 업데이터 헬퍼와 같은 스크립트를 "설치 없이 재기동만" 으로
 * 쓴다(npmSpec 빈 값). 헬퍼는 이 pid 가 끝나기를 기다렸다가 서비스 명령을 돌리고, 그것이
 * 실패하면 예전처럼 분리 자식(`--force`)으로 띄운다.
 */
function spawnServiceRelaunchHelper(out: (msg: string) => void, supervision: ServiceSupervision): boolean {
  let helperPath: string;
  try {
    helperPath = writeNpmGlobalUpdater(out);
  } catch {
    return false;
  }
  const baseArgs = (process.argv.slice(2) || []).filter((a) => a !== '--force' && a !== '-f');
  try {
    const child = spawn(
      process.execPath,
      [
        helperPath,
        String(process.pid),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        JSON.stringify(supervision.relaunch),
        process.execPath,
        process.argv[1] || '',
        ...baseArgs,
      ],
      { detached: true, stdio: 'ignore', cwd: tmpdir(), env: process.env, shell: false, windowsHide: true },
    );
    child.unref();
    return true;
  } catch (err: any) {
    out(`Self-update: could not spawn the service relaunch helper: ${err?.message ?? err}`);
    return false;
  }
}
