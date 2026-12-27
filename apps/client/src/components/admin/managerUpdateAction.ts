import { t as translate } from '../../i18n/core';
import { newerManagerVersion } from '../../runtime/managerVersions';
/**
 * Agent Manager 카드의 "버전 액션" 순수 로직 — 어떤 버튼을 어떤 문구로 보여줄지.
 * 컴포넌트에서 분리해 node:test 로 직접 구동한다(viewMode.ts 선례).
 *
 *   - restart:  디스크 설치본(installed_version)이 실행 중(plugin_version)과 다르다 —
 *               `npm i -g` 가 프로세스 밖에서 돌았다. 설치 없이 재기동만 하면 된다.
 *               update_manager 를 보내면 매니저가 설치를 건너뛰고 바로 재기동한다(부팅 검증 포함).
 *
 * 업데이트·재기동은 돌고 있는 작업을 기다리지 않는다 — 매니저가 끊길 작업을 저장했다가 재시작 뒤 AWB 가
 * 티켓을 다시 보내고, 끊긴 세션은 그 호스트의 operator 에게 이어서 진행하도록 넘긴다(INTERRUPTED_WORK_NOTE).
 *   - update:   레지스트리에 더 새 버전이 있다 — 기존 Update. 확인에 실패해 버전을 모르는 호스트도 시도할 수 있다.
 *   - latest:   올릴 것이 없다.
 *   - unknown:  최신 버전을 모른다 — 구버전 매니저라 보고하지 않거나, 첫 확인이 아직 끝나지 않았다.
 */
export interface ManagerUpdateActionInput {
  plugin_version: string;
  latest_version?: string | null;
  update_available?: boolean;
  installed_version?: string | null;
  restart_required?: boolean;
  install_mode?: string | null;
  update_channel?: string | null;
  update_last_error?: string | null;
  update_skipped_version?: string | null;
  update_failed_version?: string | null;
  update_failure_reason?: string | null;
}

export type ManagerUpdateAction =
  | { kind: 'restart'; label: string; title: string; confirm: string }
  | { kind: 'update'; label: string; title: string; confirm: string }
  | { kind: 'latest'; label: string; title: string }
  | { kind: 'unknown'; label: string; title: string };

const INTERRUPTED_WORK_NOTE =
  'Running work is not waited for: after the restart AWB re-sends interrupted tickets and asks the host\'s operator to continue interrupted sessions.';

/** `newest` — 연결된 다른 호스트가 npm 에서 읽은 가장 새 버전(runtime/managerVersions.ts). */
export function managerUpdateAction(inst: ManagerUpdateActionInput, newest: string | null = null): ManagerUpdateAction {
  if (inst.restart_required && inst.installed_version) {
    return {
      kind: 'restart',
      label: translate('Restart to apply v{0}', { 0: inst.installed_version }),
      title:
        translate('v{0} is already installed on this host but the running manager is still v{1}. ', { 0: inst.installed_version, 1: inst.plugin_version }) +
        translate('Restarting loads the installed build (no reinstall).'),
      confirm:
        translate('v{0} is already installed on this host (running v{1}). ', { 0: inst.installed_version, 1: inst.plugin_version }) +
        translate('Restart the manager now to load it? ') + translate(INTERRUPTED_WORK_NOTE),
    };
  }
  // 이 호스트의 확인 주기(5분)가 아직 돌지 않았어도 다른 호스트가 새 버전을 봤으면 올릴 수 있다 —
  // 매니저는 누를 때 npm 을 다시 확인한다.
  const newer = inst.latest_version ? newerManagerVersion(inst, newest) : null;
  if (inst.update_available || (newer && newer !== inst.update_skipped_version)) {
    const target = newer || inst.latest_version || '?';
    return {
      kind: 'update',
      label: translate('Update → v{0}', { 0: target }),
      title:
        inst.install_mode === 'npm-global'
          ? translate('Update from v{0} → v{1} (npm i -g --ignore-scripts awb-agent-manager@latest, then restart).', { 0: inst.plugin_version, 1: target })
          : translate('Update from v{0} → v{1} (git pull + npm ci + build, then re-exec).', { 0: inst.plugin_version, 1: target }),
      confirm:
        inst.install_mode === 'npm-global'
          ? translate('Update this manager? It will reinstall from npm (npm i -g --ignore-scripts awb-agent-manager@latest) and restart. ') + translate(INTERRUPTED_WORK_NOTE)
          : translate('Update this manager? It will pull the latest source, rebuild, and restart. ') + translate(INTERRUPTED_WORK_NOTE),
    };
  }
  if (inst.update_available === undefined) {
    return { kind: 'unknown', label: translate('업데이트 확인 불가'), title: translate('이 매니저는 업데이트 확인을 보고하지 않는다 (구버전).') };
  }
  // 레지스트리를 한 번도 읽지 못했으면 "최신" 이 아니라 모르는 것이다.
  if (!inst.latest_version && inst.update_channel !== 'off') {
    // 확인에 실패한 호스트도 누를 수 있다. 매니저는 누를 때 npm 을 다시 확인하고, 안 되면 이유를 답한다.
    // 1.6.401 까지의 매니저는 부팅 때 npm 이 한 번 늦으면 'unknown' 으로 남아 스스로는 다시 확인하지 않는다.
    if (inst.install_mode === 'unknown' || inst.update_last_error) {
      return {
        kind: 'update',
        label: translate('Try update'),
        title: translate('This host could not check for updates. You can still try.'),
        confirm: translate('Update this manager? It will reinstall from npm (npm i -g --ignore-scripts awb-agent-manager@latest) and restart. ') + translate(INTERRUPTED_WORK_NOTE),
      };
    }
    return { kind: 'unknown', label: translate('Checking for updates…'), title: translate('Update checker has not yet completed its first poll') };
  }
  // 새 버전이 있지만 이 호스트에서 실패해 건너뛰는 중이다 — "최신" 이 아니다.
  if (newer) return { kind: 'unknown', label: translate('Update → v{0}', { 0: newer }), title: updateFailureBadge(inst)?.title ?? '' };
  return { kind: 'latest', label: translate('최신'), title: translate('올릴 것이 없다.') };
}

/** `a` 가 `b` 보다 새롭지 않은가(x.y.z 코어만). 둘 중 하나라도 못 읽으면 false. */
function notNewerThan(a: string, b: string): boolean {
  const pa = /^(\d+)\.(\d+)\.(\d+)/.exec(a);
  const pb = /^(\d+)\.(\d+)\.(\d+)/.exec(b);
  if (!pa || !pb) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d < 0;
  }
  return true;
}

/** 버전 옆 배지 문구 — restart 가 필요할 때만. */
export function installedVersionBadge(inst: ManagerUpdateActionInput): string | null {
  if (!inst.restart_required || !inst.installed_version) return null;
  return translate('installed v{0} — restart required', { 0: inst.installed_version });
}

/**
 * 업데이트 실패 배지 내용 — 실패한 버전만 스킵하고 새 버전 오퍼는 막지 않으므로,
 * "왜 저 버전이 안 뜨나"의 답을 separate 배지로 둔다. 없으면 null.
 */
export function updateFailureBadge(inst: ManagerUpdateActionInput): { label: string; title: string } | null {
  const failed = inst.update_failed_version;
  const reason = inst.update_failure_reason;
  if (!failed && !reason) return null;
  // 지금 돌고 있는 버전(또는 이미 지나온 옛 버전)의 실패는 아무것도 막지 않는다 — 그 버전으로 매니저가
  // 떠서 하트비트를 보내고 있다. 구버전 매니저는 이 판정 없이 핀을 그대로 보고하므로 화면에서도 거른다
  // (PC.VX: "v1.6.338 (up to date) ⚠ (v1.6.338 skipped)").
  if (failed && notNewerThan(failed, inst.plugin_version)) return null;
  const skipped = inst.update_skipped_version;
  return {
    label: skipped && skipped === failed ? translate('(v{0} skipped)', { 0: failed }) : translate('(v{0} failed before)', { 0: failed || '?' }),
    title: [
      failed ? `v${failed} failed to update` : 'A previous update failed',
      reason || 'no reason recorded',
      skipped && skipped === failed
        ? 'It is skipped automatically; newer versions are still offered.'
        : 'Newer versions are still offered.',
      'To retry it, delete the pin file on the host (operator only).',
    ].join(' — '),
  };
}
