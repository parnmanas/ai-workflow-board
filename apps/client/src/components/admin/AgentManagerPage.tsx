import { t as translate, getLocale } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { usePageQuery } from '../../hooks/usePageQuery';
import { api } from '../../api';
import { tokens, alpha } from '../../tokens';
import { installedVersionBadge, managerUpdateAction, updateFailureBadge } from './managerUpdateAction';
import { followManagerUpdate, managerUpdateNotice, setManagerUpdateOutcome, useManagerUpdateNotice } from './managerUpdateRun';
import type {
  AgentManagerInstance,
  CliInstallEntry,
  PrivilegedCommandRequest,
  PairingTokenMint,
  PairingTokenSafe,
  AcpAdapterReport,
} from '../../types';
import { useBoardStreamEvent } from '../../contexts/BoardStreamContext';
import { useToast } from '../../contexts/ToastContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { Button, Input, Modal } from '../common';
import { TagChips, TagEditor, useTagFilter } from '../common/Tags';
// Runtime Hosts와 실행 설정은 같은 모델 목록 갱신 경로를 사용한다.
import { refreshHostModels, summarizeHostModels } from '../../cli/hostModels';
import { reloadInstance, waitForCommandAck } from './agentManagerModelRefresh';
import { INSTANCE_OP, finishInstanceOp, pendingAdapterClis, pendingInstallKeys, startInstanceOp, useInstanceOps } from './instanceOps';
import { cliUpdateState, compareCliVersionStrings } from '../../utils/cliVersions';
import { posixCommandLine } from '../../utils/shellQuote';
import { AGENT_SESSIONS_CHANGED_EVENT } from '../../hooks/useAgentSessionsNav';
import { invalidateHostNames } from '../../runtime/useHostNames';
import { newerManagerVersion, newestManagerVersion } from '../../runtime/managerVersions';
import { sessionPath } from '../sessions/sessionList.logic';
import { setManagerVersions } from '../../runtime/useOutdatedManagers';

/**
 * Runtime Host administration and observability.
 *
 * Layout: master/detail split. Left column lists every heartbeating instance
 * grouped by host; right column shows connection health, manager/CLI versions,
 * recent host logs, and a restart button that
 * dispatches `restart_manager` over the agent_manager_command SSE channel
 * (re-execs the Runtime Host in place, no git pull).
 *
 * Real-time refresh: subscribes to `agent_instance_update` SSE events fired
 * by InstanceRegistryService on every upsert / TTL eviction. Steady-state
 * heartbeats (every 30s) keep `last_seen_at` ticking; missing instances drop
 * off automatically when their TTL (90s) expires server-side.
 */

const REFRESH_FALLBACK_MS = 15_000;
const RECENT_ERROR_WINDOW_MS = 10 * 60_000;

function degradedReason(inst: AgentManagerInstance): string | null {
  // 아예 실행조차 못 하는 CLI 가 가장 심각한 degraded 상태 — 먼저 노출한다
  // (ticket e299c6b3). 매니저는 해당 CLI 가 다시 정상 spawn 되면 last_spawn_error
  // 를 null 로 지우므로, 회복된 호스트는 여기서 사라진다.
  if (inst.last_spawn_error) {
    const cli = inst.last_spawn_error_cli ? `${inst.last_spawn_error_cli} ` : '';
    return translate('{0}spawn failing: {1}', { 0: cli, 1: inst.last_spawn_error });
  }
  const breakerCount = inst.open_breaker_count ?? 0;
  const errorAt = inst.last_error_upload_at ? new Date(inst.last_error_upload_at).getTime() : 0;
  const recentError = Number.isFinite(errorAt) && errorAt > 0 && Date.now() - errorAt <= RECENT_ERROR_WINDOW_MS;
  if (breakerCount > 0 && recentError) return `${breakerCount} open breaker(s); recent error upload`;
  if (breakerCount > 0) return translate('{0} open circuit breaker(s)', { 0: breakerCount });
  if (recentError) return translate('recent error upload ({0})', { 0: formatRelative(inst.last_error_upload_at) });
  return null;
}

function formatRelative(ts: string | null | undefined): string {
  if (!ts) return '—';
  try {
    const then = new Date(ts).getTime();
    if (!Number.isFinite(then)) return ts;
    const diffSec = Math.max(0, Math.round((Date.now() - then) / 1000));
    if (diffSec < 60) return translate('{0}s ago', { 0: diffSec });
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return translate('{0}m ago', { 0: diffMin });
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return translate('{0}h ago', { 0: diffHr });
    const diffDay = Math.floor(diffHr / 24);
    return translate('{0}d ago', { 0: diffDay });
  } catch {
    return ts ?? '—';
  }
}

function formatDuration(startIso: string): string {
  try {
    const ms = Date.now() - new Date(startIso).getTime();
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return translate('{0}h {1}m', { 0: hr, 1: min % 60 });
    const days = Math.floor(hr / 24);
    return translate('{0}d {1}h', { 0: days, 1: hr % 24 });
  } catch {
    return '—';
  }
}

interface InstanceRowProps {
  inst: AgentManagerInstance;
  /** Newest published manager version any connected host knows. */
  newest: string | null;
  selected: boolean;
  onSelect(): void;
}

function InstanceRow({ inst, newest, selected, onSelect }: InstanceRowProps) {
  useLocale();
  const stale = Date.now() - new Date(inst.last_seen_at).getTime() > 60_000;
  const degraded = degradedReason(inst);
  const updateNotice = useManagerUpdateNotice(inst);
  const newer = newerManagerVersion(inst, newest);
  const newerLabel = newer ? translate('Newer version available: v{0}', { 0: newer }) : undefined;
  return (
    <button
      onClick={onSelect}
      style={{
        display: 'block',
        width: '100%',
        textAlign: 'left',
        padding: '10px 12px',
        marginBottom: 6,
        background: selected ? tokens.colors.surfaceHover : tokens.colors.surfaceCard,
        border: `1px solid ${selected ? tokens.colors.accent : tokens.colors.border}`,
        borderRadius: tokens.radii.md,
        color: tokens.colors.textStrong,
        cursor: 'pointer',
        fontFamily: 'inherit',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: '2px 6px',
              borderRadius: 4,
              background: `${alpha(tokens.colors.accent, 0x20)}`,
              color: tokens.colors.accent,
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
              flexShrink: 0,
            }}
          >
            {"Runtime Host"}</span>
          <span
            style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            title={inst.agent_name && inst.agent_name !== inst.hostname ? translate('host: {0}', { 0: inst.hostname }) : inst.hostname}
          >
            {inst.agent_name || inst.hostname}
          </span>
        </div>
        {degraded && (
          <span
            style={{ fontSize: 10, fontWeight: 700, color: tokens.colors.warning, textTransform: 'uppercase' }}
            title={degraded}
          >
            {translate('degraded')}</span>
        )}
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: '50%',
            background: stale || degraded ? tokens.colors.warning : newer ? tokens.colors.update : tokens.colors.success,
            flexShrink: 0,
          }}
          data-testid="host-status-dot"
          title={stale ? translate('Heartbeat stale') : degraded || newerLabel || translate('Heartbeating')}
        />
      </div>
      <div style={{ marginTop: 4, fontSize: 11, color: tokens.colors.textMuted }}>
        <span
          data-testid="host-manager-version"
          title={newerLabel}
          style={newer ? { color: tokens.colors.update, fontWeight: 600 } : undefined}
        >
          {translate('v')}{inst.plugin_version}{newer && ` → v${newer}`}
        </span>{' '}
        · {inst.cli_adapters.join(', ') || translate('CLI 정보 없음')}
      </div>
      <div style={{ marginTop: 2, fontSize: 11, color: tokens.colors.textMuted }}>
        {translate('last seen')} {formatRelative(inst.last_seen_at)} {translate('· up')} {formatDuration(inst.started_at)}
      </div>
      {updateNotice && (
        <div style={{ marginTop: 2, fontSize: 11, color: tokens.colors.warning }}>⚠ {updateNotice.title}</div>
      )}
      <TagChips tags={inst.tags} style={{ marginTop: 6, color: tokens.colors.textSecondary }} />
    </button>
  );
}

/** 회귀 테스트가 Details 진입 경로를 실제로 마운트해 검증할 수 있도록 노출한다
 *  (ticket 20fff298). 페이지 전체를 띄우지 않고 이 컴포넌트만 렌더하면 되므로,
 *  버튼 렌더 조건을 소스 정규식이 아니라 실제 DOM 으로 단언할 수 있다. */
export function InstanceDetail({ inst, newest = null, onRenamed, onTagged }: {
  inst: AgentManagerInstance;
  newest?: string | null;
  onRenamed?: (hostId: string, name: string) => void;
  onTagged?: (hostId: string, tags: string[]) => void;
}) {
  useLocale();
  const newer = newerManagerVersion(inst, newest);
  const versionAction = managerUpdateAction(inst, newest);
  const { showToast } = useToast();
  const confirm = useConfirm();
  const degraded = degradedReason(inst);
  const [logs, setLogs] = useState<any[] | null>(null);
  // 진행 중 플래그는 **호스트별 스토어**에서 읽는다(instanceOps.ts). 이 컴포넌트는 선택된
  // 호스트 하나만 그리고 호스트를 바꿔도 재사용되므로, useState 로 두면 A 의 진행 중이 B 화면을
  // 잠갔다 — A 의 CLI 를 올리는 동안 B 의 CLI 를 못 올린 원인이다.
  const activeOps = useInstanceOps(inst.instance_id);
  const restartPending = activeOps.has(INSTANCE_OP.restart);
  const updatePending = activeOps.has(INSTANCE_OP.updateManager);
  const updateNotice = useManagerUpdateNotice(inst);
  const refreshModelsPending = activeOps.has(INSTANCE_OP.refreshModels);
  // 진행 중인 **설치본 키** 집합 — 같은 호스트의 다른 설치본은 동시에 올릴 수 있다. 진짜
  // 레이스(같은 npm prefix 공유)는 매니저의 withCliUpdateLock 이 막는다.
  const updateCliPending = pendingInstallKeys(activeOps);
  const adapterPending = pendingAdapterClis(activeOps);
  const updateAllCliPending = activeOps.has(INSTANCE_OP.updateAllClis);
  // 권한 상승이 필요한 설치본의 Update 를 눌렀을 때 뜨는 비밀번호 모달의 대상.
  // 비밀번호 자체는 이 컴포넌트가 아니라 모달 안에서만 살고, 제출되는 즉시
  // 티켓으로 바뀌어 사라진다 — 여기에 담아 두지 않는다.
  const [sudoPrompt, setSudoPrompt] = useState<{ cli: string; bin: string; method: string } | null>(null);
  // 이 패널은 호스트를 바꿔도 재사용된다 — 호스트 A 에서 연 sudo 대상(A 의 설치본 경로)이
  // 남아 있으면 B 의 instance id 로 제출되어 "그런 설치본 없음" 으로 거절된다. 바뀌면 비운다.
  useEffect(() => {
    setSudoPrompt(null);
  }, [inst.instance_id]);
  const loadLogs = useCallback(async () => {
    try {
      const data = await api.getAgentManagerInstanceLogs(inst.instance_id, 100);
      setLogs(data);
    } catch (err: any) {
      showToast(translate('Failed to load logs: {0}', { 0: err?.message || err }), 'error');
      setLogs([]);
    }
  }, [inst.instance_id, showToast]);

  useEffect(() => {
    setLogs(null);
    loadLogs();
  }, [inst.instance_id, loadLogs]);

  // Dispatch restart_manager SSE command via the /restart admin endpoint.
  // Server returns 202 with command_id + a short message; the manager later
  // re-execs and reappears as an `agent_instance_update` event with the
  // same manager version (the wire field is plugin_version; no polling needed here).
  const handleRestart = async () => {
    const id = inst.instance_id;
    if (restartPending) return;
    const ok = await confirm({
      title: translate('Restart manager'),
      message: translate('Restart this manager? Every in-flight subagent, chat session, and ticket session on this host will be terminated. The manager will re-exec in place and reappear in ~30s.'),
      confirmLabel: translate('Restart'),
    });
    if (!ok) return;
    if (!startInstanceOp(id, INSTANCE_OP.restart)) return;
    try {
      const resp: any = await api.restartAgentManagerInstance(id);
      const idTail = typeof resp?.command_id === 'string' ? ` (id=${resp.command_id.slice(0, 8)})` : '';
      showToast(
        translate('{0}{1} — manager will reappear in ~30s.', { 0: resp?.message || translate('restart_manager dispatched'), 1: idTail }),
        'success',
      );
    } catch (err: any) {
      showToast(translate('Restart failed: {0}', { 0: err?.message || err }), 'error');
    } finally {
      finishInstanceOp(id, INSTANCE_OP.restart);
    }
  };

  const handleUpdate = async () => {
    const id = inst.instance_id;
    if (updatePending) return;
    const action = versionAction;
    const ok = await confirm({
      title: action.kind === 'restart' ? translate('Restart manager') : translate('Update manager'),
      message:
        action.kind === 'restart' || action.kind === 'update'
          ? action.confirm
          : translate('Update this manager? It will reinstall from npm and restart.'),
      confirmLabel: action.kind === 'restart' ? translate('Restart') : translate('Update'),
      danger: false,
    });
    if (!ok) return;
    if (!startInstanceOp(id, INSTANCE_OP.updateManager)) return;
    const host = inst.agent_name || inst.hostname;
    setManagerUpdateOutcome(inst.agent_id, null);
    try {
      const resp = await api.sendAgentManagerCommand(id, { command: 'update_manager' });
      showToast(translate('Updating {0}. This can take a few minutes.', { 0: host }), 'info');
      const outcome = await followManagerUpdate(inst, resp.command_id);
      setManagerUpdateOutcome(inst.agent_id, outcome);
      const notice = managerUpdateNotice(outcome);
      if (outcome.kind === 'updated') showToast(translate('{0} now runs v{1}.', { 0: host, 1: outcome.version }), 'success');
      else if (outcome.kind === 'up_to_date') showToast(translate('{0} is already on the newest version.', { 0: host }), 'info');
      else if (outcome.kind === 'in_flight') showToast(translate('{0} is already updating or restarting.', { 0: host }), 'info');
      else if (notice) {
        // 이유는 호스트 화면에도 남는다. 다른 호스트를 보고 있어도 읽을 수 있게 토스트를 길게 둔다.
        showToast(`${host}: ${notice.body || notice.detail || notice.title}`, outcome.kind === 'failed' ? 'error' : 'info', { durationMs: 12_000 });
      }
    } catch (err: any) {
      showToast(translate('update_manager failed: {0}', { 0: err?.message || err }), 'error');
    } finally {
      finishInstanceOp(id, INSTANCE_OP.updateManager);
    }
  };

  // ticket 40110b64 — 호스트에서 claude / codex CLI 를 업그레이드한 뒤, 매니저를
  // 재시작하지 않고 모델 목록만 다시 열거한다. 매니저 프로세스와 실행 중인 세션은
  // 그대로 유지된다(재열거는 어댑터 introspection 일 뿐이다).
  //
  // 완료 판정은 **발급된 command_id 의 ack** 로만 한다. 202 는 디스패치 수락일
  // 뿐이고, 하트비트는 30초마다 알아서 돌기 때문에 "하트비트가 왔다" 를 완료로
  // 쓰면 커맨드와 무관한 정기 하트비트가 조건을 충족시켜 재열거 전 값을 성공으로
  // 오표시한다(리뷰 지적). 성공 ack 이후에만 인스턴스 목록을 다시 읽는다.
  const handleRefreshModels = async () => {
    const id = inst.instance_id;
    if (!startInstanceOp(id, INSTANCE_OP.refreshModels)) return;
    try {
      // 모든 모델 화면과 같은 경로 — 서버가 재열거 커맨드의 ack 를 기다린 뒤 새 목록을 준다.
      const fresh = await refreshHostModels(inst.agent_id, { force: true });
      if (!fresh) throw new Error(translate('갱신 결과를 받지 못했습니다'));
      const summary = summarizeHostModels(fresh);
      showToast(translate('모델 목록 갱신 완료{0}', { 0: summary ? ` — ${summary}` : '' }), 'success');
    } catch (err: any) {
      showToast(translate('refresh_available_models failed: {0}', { 0: err?.message || err }), 'error');
    } finally {
      finishInstanceOp(id, INSTANCE_OP.refreshModels);
    }
  };

  // 호스트에 설치된 CLI **한 설치본**을 올린다. 올리는 방법은 매니저가 그 설치본의
  // 레이아웃에서 정한다(`npm --prefix …` / 자체 업데이터 / …). refresh_available_models
  // 와 같은 이유로 **ack 를 직접 기다린다**: 업데이터는 npm 왕복이라 수십 초가
  // 걸리고, 디스패치 토스트만으로는 올라갔는지 알 수 없다. 매니저 프로세스는
  // 재시작되지 않지만, 이후 spawn 되는 CLI 는 새 버전이다.
  //
  // `bin` 은 같은 CLI 가 여러 벌 깔린 호스트에서 어느 설치본인지 못 박는다 —
  // 생략하면 매니저가 지금 해석되는 설치본을 고른다.
  const handleUpdateCli = async (cli: string, bin?: string, sudoTicket?: string) => {
    // 호출 시점의 호스트를 붙잡는다 — 끝날 때 사용자는 이미 다른 호스트를 보고 있을 수 있다.
    const id = inst.instance_id;
    const host = inst.hostname;
    const op = INSTANCE_OP.updateCli(bin || cli);
    // 같은 호스트의 같은 설치본 중복 클릭만 막는다. 다른 설치본·다른 호스트는 동시에 된다.
    if (!startInstanceOp(id, op)) return;
    try {
      const resp = await api.sendAgentManagerCommand(id, {
        command: 'update_cli',
        // sudo_ticket 은 **티켓 id 일 뿐 비밀번호가 아니다**. 매니저가 권한 상승이
        // 실제로 필요한 순간에 이 id 로 서버에서 1회 당겨 간다.
        args: { cli, ...(bin ? { bin } : {}), ...(sudoTicket ? { sudo_ticket: sudoTicket } : {}) },
      });
      const idTail = ` (id=${resp.command_id.slice(0, 8)})`;
      // CLI 업데이터는 모델 재열거보다 훨씬 오래 걸리므로 창을 넓게 잡는다(~4분).
      const ack = await waitForCommandAck(resp.command_id, { attempts: 120, intervalMs: 2000 });
      if (ack.state === 'error') {
        showToast(translate('[{0}] {1} 업데이트 실패{2} — {3}', { 0: host, 1: cli, 2: idTail, 3: ack.detail || translate('사유 미상') }), 'error');
        return;
      }
      if (ack.state !== 'ok') {
        showToast(
          translate('[{0}] update_cli 전송됨{1} — 아직 진행 중입니다. 끝나면 다음 하트비트에 새 버전이 실립니다.', { 0: host, 1: idTail }),
          'info',
        );
        return;
      }
      await reloadInstance(id);
      showToast(`[${host}] ${ack.detail || translate('{0} 업데이트 완료{1}', { 0: cli, 1: idTail })}`, 'success');
    } catch (err: any) {
      showToast(translate('[{0}] update_cli failed: {1}', { 0: host, 1: err?.message || err }), 'error');
    } finally {
      finishInstanceOp(id, op);
    }
  };

  // ACP 어댑터 하나를 올린다. 매니저 홈에 최신을 설치하고, 매니저는 홈 설치본과 번들본 중 더 새
  // 것을 쓴다 — 번들본은 매니저 의존성 범위에 묶여 새 어댑터를 따라오지 못하기 때문이다. 매니저는
  // 재시작되지 않는다. 이미 열린 세션은 옛 어댑터 프로세스를 그대로 쓰므로 Restart 해야 적용된다.
  const handleUpdateAdapter = async (cli: string) => {
    const id = inst.instance_id;
    const host = inst.hostname;
    const op = INSTANCE_OP.updateAdapter(cli);
    if (!startInstanceOp(id, op)) return;
    try {
      const resp = await api.sendAgentManagerCommand(id, { command: 'update_acp_adapter', args: { cli } });
      const idTail = ` (id=${resp.command_id.slice(0, 8)})`;
      const ack = await waitForCommandAck(resp.command_id, { attempts: 150, intervalMs: 2000 });
      if (ack.state === 'error') {
        showToast(translate('[{0}] {1} 어댑터 업데이트 실패{2} — {3}', { 0: host, 1: cli, 2: idTail, 3: ack.detail || translate('사유 미상') }), 'error');
        return;
      }
      if (ack.state !== 'ok') {
        showToast(translate('[{0}] update_acp_adapter 전송됨{1} — 아직 진행 중입니다. 끝나면 다음 하트비트에 새 버전이 실립니다.', { 0: host, 1: idTail }), 'info');
        return;
      }
      await reloadInstance(id);
      showToast(`[${host}] ${ack.detail || translate('{0} 어댑터 업데이트 완료{1}', { 0: cli, 1: idTail })}`, 'success');
    } catch (err: any) {
      showToast(translate('[{0}] update_acp_adapter failed: {1}', { 0: host, 1: err?.message || err }), 'error');
    } finally {
      finishInstanceOp(id, op);
    }
  };

  // 올릴 수 있는 설치본을 한 번에 전부. 매니저가 자기 설치 열거로 대상을 정하고
  // 설치본 단위로 실패를 격리한 뒤 요약 한 줄로 ack 한다 — 하나라도 실패하면
  // error ack 이므로 "다 됐다" 로 뭉개지지 않는다.
  const handleUpdateAllClis = async () => {
    const id = inst.instance_id;
    const host = inst.hostname;
    if (updateAllCliPending) return;
    const ok = await confirm({
      title: translate('모든 CLI 업데이트'),
      message:
        translate('{0} 에서 올릴 수 있는 CLI 설치본과 뒤처진 ACP 어댑터를 전부 최신으로 올립니다. ', { 0: inst.hostname }) +
        translate('같은 설치 디렉터리를 공유하는 설치본끼리만 차례로 돌고, 나머지는 동시에 올라갑니다. ') +
        translate('sudo 가 필요한 설치본은 건너뛰고 결과에 그렇다고 적습니다. ') +
        translate('이 장비의 모든 에이전트·세션이 다음 spawn 부터 새 버전을 씁니다. 계속할까요?'),
      confirmLabel: translate('전부 업데이트'),
      danger: false,
    });
    if (!ok) return;
    if (!startInstanceOp(id, INSTANCE_OP.updateAllClis)) return;
    try {
      const resp = await api.sendAgentManagerCommand(id, {
        command: 'update_all_clis',
        args: {},
      });
      const idTail = ` (id=${resp.command_id.slice(0, 8)})`;
      // 여러 벌을 올리므로 한 벌짜리(~4분)보다 창을 넓게 잡는다.
      const ack = await waitForCommandAck(resp.command_id, { attempts: 240, intervalMs: 2000 });
      if (ack.state === 'error') {
        showToast(translate('[{0}] CLI 전체 업데이트 실패{1} — {2}', { 0: host, 1: idTail, 2: ack.detail || translate('사유 미상') }), 'error');
        return;
      }
      if (ack.state !== 'ok') {
        showToast(
          translate('[{0}] update_all_clis 전송됨{1} — 아직 진행 중입니다. 끝나면 다음 하트비트에 새 버전이 실립니다.', { 0: host, 1: idTail }),
          'info',
        );
        return;
      }
      await reloadInstance(id);
      showToast(`[${host}] ${ack.detail || translate('CLI 전체 업데이트 완료{0}', { 0: idTail })}`, 'success');
    } catch (err: any) {
      showToast(translate('[{0}] update_all_clis failed: {1}', { 0: host, 1: err?.message || err }), 'error');
    } finally {
      finishInstanceOp(id, INSTANCE_OP.updateAllClis);
    }
  };

  const sudoModal = sudoPrompt ? (
    <SudoPasswordModal
      instanceId={inst.instance_id}
      hostId={inst.host_id || inst.agent_id}
      hostname={inst.agent_name || inst.hostname}
      target={sudoPrompt}
      onClose={() => setSudoPrompt(null)}
      onTicket={(ticketId) => {
        const { cli, bin } = sudoPrompt;
        setSudoPrompt(null);
        void handleUpdateCli(cli, bin, ticketId);
      }}
    />
  ) : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minHeight: '100%' }}>
      {sudoModal}
      {/* Header */}
      <div
        style={{
          padding: 16,
          background: tokens.colors.surfaceCard,
          border: `1px solid ${tokens.colors.border}`,
          borderRadius: tokens.radii.md,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span
            style={{
              fontSize: 11,
              fontWeight: 700,
              padding: '3px 8px',
              borderRadius: 4,
              background: `${alpha(tokens.colors.accent, 0x20)}`,
              color: tokens.colors.accent,
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
            }}
          >
            {"Runtime Host"}</span>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: tokens.colors.textPrimary }}>
            {inst.agent_name || inst.hostname}
          </h2>
          <HostNameEditor key={inst.host_id || inst.agent_id} hostId={inst.host_id || inst.agent_id}
            name={inst.agent_name || inst.hostname} onRenamed={onRenamed} />
          {inst.agent_name && inst.agent_name !== inst.hostname && (
            <span
              style={{ fontSize: 12, color: tokens.colors.textMuted }}
              title={translate('매니저가 실행되는 장비의 호스트 이름')}
            >
              {translate('host:')} {inst.hostname}
            </span>
          )}
          <span style={{ fontSize: 12, color: tokens.colors.textMuted, fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
            {inst.instance_id}
          </span>
          {degraded && (
            <span
              style={{ fontSize: 11, fontWeight: 700, padding: '3px 8px', borderRadius: 4, color: tokens.colors.warning, background: tokens.colors.warningBg }}
              title={degraded}
            >
              {translate('DEGRADED ·')} {degraded}
            </span>
          )}
        </div>
        <div style={{ marginTop: 10 }}>
          <TagEditor
            key={inst.host_id || inst.agent_id}
            kind="host"
            tags={inst.tags || []}
            onSave={async (next) => {
              const saved = await api.setRuntimeHostTags(inst.host_id || inst.agent_id, next);
              onTagged?.(saved.id, saved.tags);
            }}
          />
        </div>
        <dl
          style={{
            margin: '12px 0 0 0',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))',
            gap: '8px 16px',
            fontSize: 12,
            color: tokens.colors.textSecondary,
          }}
        >
          <div>
            <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              {translate('Host ID')}</dt>
            <dd style={{ margin: 0, color: tokens.colors.textStrong, fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
              {inst.host_id || inst.agent_id}
            </dd>
          </div>
          <div>
            <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              {translate('PID / CLI')}</dt>
            <dd style={{ margin: 0, color: tokens.colors.textStrong }}>
              {inst.pid || '—'} / {inst.cli}
            </dd>
          </div>
          <div>
            <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              {translate('Started')}</dt>
            <dd style={{ margin: 0, color: tokens.colors.textStrong }}>
              {formatRelative(inst.started_at)} {translate('(up')} {formatDuration(inst.started_at)})
            </dd>
          </div>
          <div>
            <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              {translate('Last heartbeat')}</dt>
            <dd style={{ margin: 0, color: tokens.colors.textStrong }}>
              {formatRelative(inst.last_seen_at)}
            </dd>
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              {translate('Registered CLI adapters')}</dt>
            <dd style={{ margin: 0, color: tokens.colors.textStrong }}>
              {inst.cli_adapters.length === 0 ? '—' : inst.cli_adapters.join(', ')}
            </dd>
          </div>
          {inst.mode === 'manager' && (
            <>
              {inst.paired_at && (
                <div>
                  <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    {translate('Paired')}</dt>
                  <dd style={{ margin: 0, color: tokens.colors.textStrong }}>
                    {formatRelative(inst.paired_at)}
                  </dd>
                </div>
              )}
              {/* ticket d34075b5 — durable, server-visible dispatch-block signal.
                  Cumulative per-reason count of dispatches dropped at the manager's
                  worktree / push-credential preflight gate (a shared-pool
                  `pool_exhausted` starvation was previously invisible until
                  e7c87517's 24h no-progress backstop). Shown only when non-empty;
                  pool exhaustion is highlighted since it self-recovers via the
                  manager's on-demand reclaim but signals a leaking / undersized pool. */}
              {inst.dispatch_block_counts && Object.keys(inst.dispatch_block_counts).length > 0 && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    {translate('Dispatch blocks (cumulative since boot)')}</dt>
                  <dd style={{ margin: '4px 0 0', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {Object.entries(inst.dispatch_block_counts)
                      .sort((a, b) => b[1] - a[1])
                      .map(([kind, n]) => {
                        const isPool = kind === 'worktree:pool_exhausted';
                        return (
                          <span
                            key={kind}
                            title={
                              isPool
                                ? translate('Shared warm-pool exhausted — every slot was an active lease (usually a leaked lease from a worker that died uncleanly). The manager reclaims on-demand + on a 5-min tick; a persistent count signals a leaking or undersized pool.')
                                : translate('Dispatch dropped at the worktree / push-credential preflight gate.')
                            }
                            style={{
                              fontSize: 11,
                              fontFamily: 'monospace',
                              padding: '2px 8px',
                              borderRadius: 4,
                              color: isPool ? tokens.colors.warning : tokens.colors.textStrong,
                              background: isPool ? tokens.colors.warningBg : tokens.colors.surfaceSubtle,
                            }}
                          >
                            {kind} ×{n}
                          </span>
                        );
                      })}
                  </dd>
                </div>
              )}
            </>
          )}
        </dl>

        {/* Agent Manager 자신의 버전과 업데이트.

            예전에는 Update 버튼이 `update_available` 일 때만 액션 줄 한복판에
            나타났다. 그래서 최신인 호스트에서는 "여기서 매니저를 올릴 수 있다" 는
            사실 자체가 화면에서 사라졌고, 운영자는 어디서 올리는지 찾을 수 없었다.
            버전과 상태는 늘 보이고, 올릴 수 있을 때만 버튼이 활성화된다. */}
        {inst.mode === 'manager' && (
          <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${tokens.colors.border}` }}>
            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: tokens.colors.textMuted, marginBottom: 8 }}>
              {translate('Agent Manager')}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: newer ? tokens.colors.update : tokens.colors.textStrong, fontFamily: 'monospace' }}>
                {translate('v')}{inst.plugin_version}
              </span>
              <span style={{ fontSize: 11, color: tokens.colors.textMuted }}>
                {inst.install_mode === null ? '' : inst.install_mode || translate('install mode unknown')}
              </span>
              {installedVersionBadge(inst) && (
                <span
                  data-testid="manager-restart-required"
                  style={{ fontSize: 11, color: tokens.colors.warning, fontFamily: 'monospace' }}
                  title={translate('The package on disk was replaced (e.g. npm i -g from a shell or session) while this process kept running the older build. Restart to load it.')}
                >
                  ({installedVersionBadge(inst)})
                </span>
              )}
              <ManagerVersionBadge inst={inst} newer={newer} />
              <UpdateFailureBadge inst={inst} />
              <div style={{ flex: 1 }} />
              {versionAction.kind === 'restart' || versionAction.kind === 'update' ? (
                <button
                  onClick={handleUpdate}
                  disabled={updatePending}
                  style={{
                    padding: '6px 14px',
                    fontSize: 12,
                    fontWeight: 600,
                    background: updatePending ? tokens.colors.surfaceHover : tokens.colors.success,
                    color: updatePending ? tokens.colors.textMuted : tokens.colors.surface,
                    border: 'none',
                    borderRadius: tokens.radii.md,
                    cursor: updatePending ? 'wait' : 'pointer',
                    fontFamily: 'inherit',
                  }}
                  title={versionAction.title}
                >
                  {updatePending ? (versionAction.kind === 'restart' ? translate('Restarting…') : translate('Updating…')) : versionAction.label}
                </button>
              ) : (
                // 버튼을 숨기지 않고 비활성으로 남긴다 — "여기가 매니저를 올리는
                // 자리" 라는 사실은 최신일 때도 보여야 한다.
                <button
                  disabled
                  style={{
                    padding: '6px 14px',
                    fontSize: 12,
                    fontWeight: 600,
                    background: 'transparent',
                    color: tokens.colors.textMuted,
                    border: `1px solid ${tokens.colors.border}`,
                    borderRadius: tokens.radii.md,
                    cursor: 'default',
                    fontFamily: 'inherit',
                  }}
                  title={versionAction.title}
                >
                  {versionAction.label}
                </button>
              )}
            </div>
            {updateNotice && !updatePending && (
              <div
                role="alert"
                data-testid="manager-update-notice"
                style={{
                  marginTop: 10,
                  padding: '8px 10px',
                  border: `1px solid ${tokens.colors.border}`,
                  borderLeft: `3px solid ${tokens.colors.warning}`,
                  borderRadius: tokens.radii.md,
                  fontSize: 12,
                  lineHeight: 1.5,
                  color: tokens.colors.textStrong,
                  overflowWrap: 'anywhere',
                }}
              >
                <div style={{ fontWeight: 600 }}>{updateNotice.title}</div>
                {updateNotice.body && <div>{updateNotice.body}</div>}
                {updateNotice.detail && (
                  <div style={{ marginTop: 2, fontSize: 11, color: tokens.colors.textMuted }}>{updateNotice.detail}</div>
                )}
              </div>
            )}
          </div>
        )}

        {/* CLI 설치본 — 예전에는 사실 나열(<dl>) 한복판에 끼어 있어서, 정작
            "이 장비의 claude 가 몇 버전이고 어디서 올리나" 를 찾을 수가 없었다.
            버전과 Update 버튼은 이 화면에 온 이유 그 자체라 제목을 단 자기 자리에
            둔다. */}
        {inst.mode === 'manager' && (
          <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${tokens.colors.border}` }}>
            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: tokens.colors.textMuted, marginBottom: 8 }}>
              {translate('CLI 설치본')}</div>
            <InstalledCliVersions
              inst={inst}
              hideLabel
              pending={updateCliPending}
              onUpdateAll={handleUpdateAllClis}
              updateAllPending={updateAllCliPending}
              onUpdateAdapter={(cli) => void handleUpdateAdapter(cli)}
              adapterPending={adapterPending}
              onUpdate={(cli, bin, needsSudo, method) => {
                // 권한 상승이 필요한 설치본에서만 비밀번호를 묻는다. 필요 없는
                // 설치본에 대고 묻는 것은 운영자의 root 비밀번호를 괜히 네트워크에
                // 태우는 일이다.
                if (needsSudo && bin) setSudoPrompt({ cli, bin, method: method || '' });
                else void handleUpdateCli(cli, bin);
              }}
            />
          </div>
        )}

        {/* 호스트 단위 동작. `flexWrap` 이 필요한 이유: manager 인스턴스에서는 이 줄이
            최대 7개까지 늘어나는데, 감싸지 않으면 창이 좁을 때 버튼들이 눌려 라벨이
            잘리고 마지막 것이 컨테이너 밖으로 밀려 나간다. */}
        <div style={{ marginTop: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {inst.mode === 'manager' && (
            <button
              onClick={handleRefreshModels}
              disabled={refreshModelsPending}
              style={{
                padding: '6px 14px',
                fontSize: 12,
                fontWeight: 600,
                background: 'transparent',
                color: tokens.colors.textStrong,
                border: `1px solid ${tokens.colors.border}`,
                borderRadius: tokens.radii.md,
                cursor: refreshModelsPending ? 'wait' : 'pointer',
                fontFamily: 'inherit',
                opacity: refreshModelsPending ? 0.6 : 1,
              }}
              title={
                translate('이 호스트에 설치된 CLI 들의 모델 목록을 다시 열거합니다. ') +
                translate('매니저는 재시작되지 않고 실행 중인 세션도 끊기지 않습니다. ') +
                translate('CLI 를 업그레이드한 뒤 Agent 템플릿과 실행 설정의 모델 목록을 갱신할 때 쓰세요.')
              }
            >
              {refreshModelsPending ? translate('모델 갱신 중…') : translate('Refresh models')}
            </button>
          )}
          <button
            onClick={handleRestart}
            disabled={restartPending}
            style={{
              padding: '6px 14px',
              fontSize: 12,
              fontWeight: 600,
              background: restartPending ? tokens.colors.surfaceHover : tokens.colors.warning,
              color: restartPending ? tokens.colors.textMuted : tokens.colors.surface,
              border: 'none',
              borderRadius: tokens.radii.md,
              cursor: restartPending ? 'wait' : 'pointer',
              fontFamily: 'inherit',
            }}
            title={translate('이 Host의 매니저를 재시작합니다. 실행 중인 세션과 작업이 종료됩니다.')}
          >
            {translate('매니저 재시작')}</button>
          <button
            onClick={() => { loadLogs(); }}
            style={{
              padding: '6px 14px',
              fontSize: 12,
              fontWeight: 600,
              background: 'transparent',
              color: tokens.colors.textStrong,
              border: `1px solid ${tokens.colors.border}`,
              borderRadius: tokens.radii.md,
              cursor: 'pointer',
              fontFamily: 'inherit',
            }}
          >
            {translate('Refresh')}</button>
        </div>
      </div>

      {/* Logs */}
      <section
        style={{
          flex: 1,
          minHeight: 0,
          padding: 16,
          background: tokens.colors.surfaceCard,
          border: `1px solid ${tokens.colors.border}`,
          borderRadius: tokens.radii.md,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <h3 style={{ margin: '0 0 8px 0', fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>
          {translate('Recent logs (')}{logs?.length ?? 0})
        </h3>
        <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
          {logs === null ? (
            <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>
          ) : logs.length === 0 ? (
            <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>
              {translate('No matching log entries in the in-memory buffer.')}</div>
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              {logs.map((entry, idx) => (
                <li
                  key={entry.id ?? idx}
                  style={{
                    padding: '6px 8px',
                    background: tokens.colors.surface,
                    borderRadius: tokens.radii.xs,
                    fontFamily: 'monospace',
                    fontSize: 11,
                    color: tokens.colors.textStrong,
                    display: 'grid',
                    gridTemplateColumns: 'minmax(0, 1fr) auto auto',
                    gap: 8,
                  }}
                >
                  <span style={{ color: tokens.colors.textMuted }}>{entry.timestamp}</span>
                  <span style={{ color: entry.level === 'error' ? tokens.colors.danger : entry.level === 'warn' ? tokens.colors.warning : tokens.colors.info, fontWeight: 600 }}>
                    {entry.level}
                  </span>
                  <span style={{ color: tokens.colors.accentLight }}>{entry.category}</span>
                  <span style={{ gridColumn: '1 / -1', overflowWrap: 'anywhere' }}>{entry.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}

function HostNameEditor({ hostId, name, onRenamed }: {
  hostId: string; name: string; onRenamed?: (hostId: string, name: string) => void;
}) {
  useLocale();
  const { showToast } = useToast();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (saving || !draft.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const renamed = await api.renameRuntimeHost(hostId, draft.trim());
      onRenamed?.(renamed.id, renamed.name);
      invalidateHostNames();
      window.dispatchEvent(new window.Event(AGENT_SESSIONS_CHANGED_EVENT));
      setEditing(false);
      showToast(translate('Host 이름을 변경했습니다.'), 'success');
    } catch (err: any) {
      setError(err?.message || translate('Host 이름을 변경하지 못했습니다.'));
    } finally {
      setSaving(false);
    }
  };
  if (!editing) return <Button variant="ghost" size="sm" onClick={() => {
    setDraft(name); setError(null); setEditing(true);
  }}>{translate('이름 변경')}</Button>;
  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(); }} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', width: '100%' }}>
      <Input label={translate('Host 이름')} aria-label={translate('Host 이름')} value={draft} maxLength={200} disabled={saving} onChange={(e) => setDraft(e.target.value)} />
      <Button type="submit" variant="primary" size="sm" disabled={saving || !draft.trim() || draft.trim() === name} loading={saving}>{translate('저장')}</Button>
      <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => setEditing(false)}>{translate('취소')}</Button>
      {error && <div role="alert" style={{ fontSize: 12, color: tokens.colors.dangerLight }}>{error}</div>}
    </form>
  );
}

export default function AgentManagerPage() {
  useLocale();
  const isMobile = useMediaQuery('(max-width: 1100px)');
  const [instances, setInstances] = useState<AgentManagerInstance[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, updateQuery] = usePageQuery();
  const selectedId = query.get('instance');
  const setSelectedId = useCallback((id: string | null) => updateQuery({ instance: id }), [updateQuery]);
  const [pairOpen, setPairOpen] = useState(false);

  // Requests are numbered: an answer older than what is on the page already would bring a changed name or old tags back.
  const asked = useRef(0);
  const applied = useRef(0);
  const refresh = useCallback(async () => {
    const turn = ++asked.current;
    try {
      const data = await api.listAgentManagerInstances();
      if (turn < applied.current) return;
      applied.current = turn;
      setInstances(data);
      setManagerVersions(data);
      setLoadError(null);
    } catch (err: any) {
      setLoadError(err?.message || translate('Runtime Host 목록을 불러오지 못했습니다.'));
    } finally {
      setLoading(false);
    }
  }, []);

  const changeHost = (hostId: string, change: Partial<AgentManagerInstance>) => {
    applied.current = ++asked.current;
    setInstances((current) => current.map((inst) => ((inst.host_id || inst.agent_id) === hostId ? { ...inst, ...change } : inst)));
  };

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, REFRESH_FALLBACK_MS);
    return () => clearInterval(t);
  }, [refresh]);

  // Live updates over SSE — server emits agent_instance_update on every
  // heartbeat upsert and TTL eviction. We treat each event as a hint to
  // refetch (cheap: in-memory map) so the list reflects the registry truth
  // even if a single SSE event is dropped on the wire.
  useBoardStreamEvent('agent_instance_update', () => {
    refresh();
  });

  const { shown, filter: tagFilter } = useTagFilter(instances, !loading && !loadError);
  const grouped = useMemo(() => {
    const byHost = new Map<string, AgentManagerInstance[]>();
    for (const inst of shown) {
      const list = byHost.get(inst.hostname) || [];
      list.push(inst);
      byHost.set(inst.hostname, list);
    }
    return Array.from(byHost.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [shown, getLocale()]);

  const selectedAgent = useRef<string | null>(null);
  // Auto-select the first instance once data arrives so the right pane has
  // something to render. Drops the selection if the instance disappears.
  useEffect(() => {
    if (loading || loadError) return;
    if (instances.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    const current = instances.find((i) => i.instance_id === selectedId);
    if (current) {
      selectedAgent.current = current.agent_id;
      return;
    }
    // 업데이트·재시작한 매니저는 새 instance_id 로 돌아온다 — 보고 있던 호스트를 그대로 이어 보여 준다.
    const back = selectedId ? instances.find((i) => i.agent_id === selectedAgent.current) : undefined;
    if (back) setSelectedId(back.instance_id);
    else if (!isMobile) setSelectedId((shown[0] ?? instances[0]).instance_id);
  }, [instances, shown, isMobile, selectedId, loading, loadError, setSelectedId]);

  const selected = instances.find((i) => i.instance_id === selectedId) || null;
  const newest = useMemo(() => newestManagerVersion(instances), [instances]);
  // 루트 권한 요청은 사람이 기다리는 상태라 어느 호스트를 보고 있든 먼저 눈에 들어와야 한다.
  // 좁은 화면은 목록과 상세 중 하나만 보이므로 보이는 쪽에 둔다. 대기 중인 것이 없으면 비어 있다.
  const listOnly = isMobile && !selected;
  const approvals = <PrivilegedCommandApprovals instances={instances} />;
  return (
    <div style={{ display: 'flex', gap: 16, height: '100%', minHeight: 0, overflow: 'hidden' }}>
      {/* Master pane */}
      <div
        style={{
          width: isMobile ? '100%' : 320,
          flexShrink: 0,
          display: isMobile && selected ? 'none' : 'flex',
          flexDirection: 'column',
          minHeight: 0,
        }}
      >
        <div
          style={{
            marginBottom: 8,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span style={{ fontSize: 11, color: tokens.colors.textMuted, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {loading ? translate('Loading…') : translate('연결된 인스턴스 {0}', { 0: instances.length })}
          </span>
          <Button size="sm" variant="primary" onClick={() => setPairOpen(true)}>
            {translate('Host 연결')}</Button>
        </div>
        {loadError && (
          <div role="alert" style={{ marginBottom: 12, fontSize: 12, color: tokens.colors.dangerLight }}>
            {loadError}
            <Button size="sm" variant="secondary" onClick={refresh} style={{ marginTop: 8 }}>{translate('다시 시도')}</Button>
          </div>
        )}
        {tagFilter && <div style={{ marginBottom: 10 }}>{tagFilter}</div>}
        <div
          data-testid="runtime-hosts-list"
          style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}
        >
          {listOnly && <div style={{ marginBottom: 8 }}>{approvals}</div>}
          {grouped.length === 0 && !loading && !loadError && (
            <div
              style={{
                padding: 16,
                fontSize: 12,
                color: tokens.colors.textMuted,
                background: tokens.colors.surfaceCard,
                border: `1px dashed ${tokens.colors.border}`,
                borderRadius: tokens.radii.md,
                textAlign: 'center',
              }}
            >
              {translate('현재 연결된 Runtime Host가 없습니다. ‘Host 연결’에서 코드를 발급받아 실행할 장비의')} <code>awb-agent-manager</code>{translate('와 연결하세요.')}</div>
          )}
          {grouped.map(([host, list]) => (
            <div key={host} style={{ marginBottom: 12 }}>
              <div
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  color: tokens.colors.textMuted,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  marginBottom: 6,
                  padding: '0 4px',
                }}
              >
                {host}
              </div>
              {list.map((inst) => (
                <InstanceRow
                  key={inst.instance_id}
                  inst={inst}
                  newest={newest}
                  selected={inst.instance_id === selectedId}
                  onSelect={() => setSelectedId(inst.instance_id)}
                />
              ))}
            </div>
          ))}
        </div>
      </div>

      {/* Detail pane */}
      <div
        style={{
          display: listOnly ? 'none' : 'flex',
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {isMobile && selected && (
          <Button size="sm" variant="secondary" onClick={() => setSelectedId(null)} style={{ alignSelf: 'flex-start' }}>
            {translate('← Host 목록')}</Button>
        )}
        <div
          data-testid="mainframe-detail-scroll"
          style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}
        >
          {!listOnly && <div style={{ marginBottom: 8 }}>{approvals}</div>}
          {selected ? (
            <InstanceDetail
              inst={selected}
              newest={newest}
              onRenamed={(hostId, name) => changeHost(hostId, { agent_name: name })}
              onTagged={(hostId, tags) => changeHost(hostId, { tags })}
            />
          ) : (
            <div
              style={{
                padding: 24,
                fontSize: 12,
                color: tokens.colors.textMuted,
                background: tokens.colors.surfaceCard,
                border: `1px solid ${tokens.colors.border}`,
                borderRadius: tokens.radii.md,
              }}
            >
              {translate('Host를 선택하면 연결 상태, 매니저·CLI 버전과 로그를 확인할 수 있습니다.')}</div>
          )}
        </div>
      </div>

      <PairingDialog isOpen={pairOpen} onClose={() => setPairOpen(false)} />
    </div>
  );
}

// ─── Pairing wizard ────────────────────────────────────────────────────

interface PairingDialogProps {
  isOpen: boolean;
  onClose(): void;
}

function PairingDialog({ isOpen, onClose }: PairingDialogProps) {
  useLocale();
  const { showToast } = useToast();
  const confirm = useConfirm();
  const [pairings, setPairings] = useState<PairingTokenSafe[] | null>(null);
  const [hostName, setHostName] = useState('');
  const [minted, setMinted] = useState<PairingTokenMint | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const data = await api.listAgentManagerPairings();
      setPairings(data);
    } catch (err: any) {
      showToast(translate('Failed to load pairings: {0}', { 0: err?.message || err }), 'error');
      setPairings([]);
    }
  }, [showToast]);

  useEffect(() => {
    if (!isOpen) return;
    setMinted(null);
    refresh();
  }, [isOpen, refresh]);

  const handleMint = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const rec = await api.mintAgentManagerPairing({ agent_name: hostName.trim() || undefined });
      setMinted(rec);
      setHostName('');
      refresh();
    } catch (err: any) {
      showToast(translate('Mint failed: {0}', { 0: err?.message || err }), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (id: string) => {
    const ok = await confirm({
      title: translate('Revoke pairing token'),
      message: translate('Revoke this pairing token? Any in-flight bootstrap using it will fail.'),
      confirmLabel: translate('Revoke'),
    });
    if (!ok) return;
    try {
      await api.revokeAgentManagerPairing(id);
      refresh();
    } catch (err: any) {
      showToast(translate('Revoke failed: {0}', { 0: err?.message || err }), 'error');
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={translate('Runtime Host 연결')} maxWidth={640}>
      <p style={{ margin: '0 0 12px 0', fontSize: 12, color: tokens.colors.textSecondary }}>
        {translate('Mint a one-time token, hand it to')} <code>awb-agent-manager pair --code &lt;CODE&gt;</code> {translate('on the host that will run the manager process. Tokens expire in 10 minutes; they cannot be retrieved after the modal closes.')}</p>

      {minted && <MintedTokenPanel rec={minted} onDismiss={() => setMinted(null)} />}

      {!minted && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginBottom: 16 }}>
          <div style={{ flex: 1 }}>
            <label style={{ display: 'block', fontSize: 11, color: tokens.colors.textMuted, marginBottom: 4 }}>
              {translate('Host 이름 (선택 사항)')}</label>
            <Input
              type="text"
              value={hostName}
              placeholder={translate('e.g. desktop-mac-mini')}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setHostName(e.target.value)}
            />
          </div>
          <Button onClick={handleMint} disabled={busy} variant="primary">
            {translate('Mint token')}</Button>
        </div>
      )}

      <h3 style={{ margin: '0 0 8px 0', fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>
        {translate('Active tokens (')}{pairings?.length ?? 0})
      </h3>
      {pairings === null ? (
        <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>
      ) : pairings.length === 0 ? (
        <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('No pairing tokens outstanding.')}</div>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {pairings.map((t) => (
            <li
              key={t.id}
              style={{
                padding: 10,
                background: tokens.colors.surface,
                borderRadius: tokens.radii.sm,
                fontSize: 12,
                color: tokens.colors.textStrong,
                display: 'flex',
                gap: 12,
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
              }}
            >
              <div>
                <code
                  style={{
                    fontSize: 14,
                    fontWeight: 700,
                    letterSpacing: '0.1em',
                    color: tokens.colors.accent,
                  }}
                >
                  {t.code}
                </code>
                {t.agent_name && (
                  <span style={{ marginLeft: 8, fontSize: 11, color: tokens.colors.textMuted }}>· {t.agent_name}</span>
                )}
                <div style={{ marginTop: 2, fontSize: 11, color: tokens.colors.textMuted }}>
                  {translate('expires')} {formatRelative(t.expires_at)}
                  {t.redeemed_at && translate(' · redeemed {0}', { 0: formatRelative(t.redeemed_at) })}
                </div>
              </div>
              {!t.redeemed_at && (
                <Button size="sm" variant="danger" onClick={() => handleRevoke(t.id)}>
                  {translate('Revoke')}</Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

interface MintedTokenPanelProps {
  rec: PairingTokenMint;
  onDismiss(): void;
}

function MintedTokenPanel({ rec, onDismiss }: MintedTokenPanelProps) {
  useLocale();
  const { showToast } = useToast();

  const copy = (value: string, label: string) => {
    if (!navigator.clipboard) {
      showToast(translate('Copy not supported in this browser — value: {0}', { 0: value }), 'info');
      return;
    }
    navigator.clipboard
      .writeText(value)
      .then(() => showToast(translate('{0} copied', { 0: label }), 'success'))
      .catch(() => showToast(translate('Copy failed'), 'error'));
  };

  return (
    <div
      style={{
        padding: 12,
        marginBottom: 16,
        background: tokens.colors.surfaceHover,
        border: `1px solid ${tokens.colors.accent}`,
        borderRadius: tokens.radii.md,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ fontSize: 11, fontWeight: 600, color: tokens.colors.warning }}>
        {translate('⚠ Show ONCE. The raw token is not retrievable later.')}</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, color: tokens.colors.textMuted }}>{translate('Display code')}</span>
        <code
          style={{
            fontSize: 18,
            fontWeight: 700,
            letterSpacing: '0.15em',
            color: tokens.colors.accent,
            background: tokens.colors.surface,
            padding: '4px 10px',
            borderRadius: tokens.radii.sm,
          }}
        >
          {rec.code}
        </code>
        <Button size="sm" variant="secondary" onClick={() => copy(rec.code, translate('Code'))}>
          {translate('Copy code')}</Button>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, color: tokens.colors.textMuted }}>{translate('Raw token')}</span>
        <code
          style={{
            fontSize: 11,
            fontFamily: 'monospace',
            color: tokens.colors.textStrong,
            background: tokens.colors.surface,
            padding: '4px 8px',
            borderRadius: tokens.radii.sm,
            wordBreak: 'break-all',
            flex: 1,
            minWidth: 200,
          }}
        >
          {rec.token}
        </code>
        <Button size="sm" variant="secondary" onClick={() => copy(rec.token, translate('Token'))}>
          {translate('Copy token')}</Button>
      </div>
      <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>
        {translate('Expires')} {formatRelative(rec.expires_at)}.
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          {translate('Dismiss (acknowledge that I copied it)')}</Button>
      </div>
    </div>
  );
}

// ─── PrivilegedCommandApprovals — agent 가 요청한 root 명령의 승인 대기열 ───────
//
// 소유자가 비밀번호 관리자에서 그 호스트의 비밀번호를 에이전트에게 허용하지 않았으면,
// 실행은 운영자가 **명령을 읽고** 승인할 때만 일어난다. agent 에게 상시 sudo 를 주면 그
// agent 가 곧 root 이고, 프롬프트 인젝션 한 번이 루트 권한 탈취가 된다. 승인에는 저장된
// 비밀번호를 쓰고, 저장된 것이 없으면 그 자리에서 입력한다.
//
// 화면이 보여주는 argv 가 곧 실행되는 argv 다 — 매니저는 서버가 보관한 정본을 다시
// 받아 가서 돌린다. 그래서 여기서 읽은 것과 도는 것이 갈라질 수 없다.
//
// 기본값은 거부다: 아무도 결정하지 않으면 창이 지나며 만료된다. 그래서 이 패널은
// "대기 중일 때만" 나타나고, 평소에는 아무것도 그리지 않는다.
function PrivilegedCommandApprovals({ instances }: { instances: AgentManagerInstance[] }) {
  useLocale();
  const { showToast } = useToast();
  const [requests, setRequests] = useState<PrivilegedCommandRequest[]>([]);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setRequests(await api.listPrivilegedCommands());
    } catch {
      // 목록 조회 실패가 화면을 망가뜨리면 안 된다 — 다음 폴링이 복구한다.
    }
  }, []);

  useEffect(() => {
    refresh();
    // 승인 대기는 사람이 기다리는 상태다. 하트비트(30초)보다 촘촘히 본다.
    const t = setInterval(refresh, 10_000);
    return () => clearInterval(t);
  }, [refresh]);

  if (requests.length === 0) return null;

  const deciding = requests.find((r) => r.request_id === decidingId) ?? null;
  const whoOf = (req: PrivilegedCommandRequest) => req.agent_name || translate('session {id}', { id: (req.session_id ?? '').slice(0, 8) });
  const hostOf = (req: PrivilegedCommandRequest) => instances.find((i) => i.instance_id === req.instance_id)?.agent_name || req.hostname;

  const approve = async (req: PrivilegedCommandRequest) => {
    if (busy || (!req.saved_password && !password)) return;
    setBusy(true);
    try {
      await api.approvePrivilegedCommand(req.request_id, req.saved_password ? { use_saved_password: true } : { password });
      setPassword('');
      setDecidingId(null);
      showToast(translate('승인됨 — {0} 에서 실행 중입니다.', { 0: hostOf(req) }), 'success');
      await refresh();
    } catch (err: any) {
      setPassword('');
      showToast(translate('승인 실패: {0}', { 0: err?.message || err }), 'error');
    } finally {
      setBusy(false);
    }
  };

  const deny = async (req: PrivilegedCommandRequest) => {
    try {
      await api.denyPrivilegedCommand(req.request_id);
      showToast(translate('거부했습니다.'), 'info');
      await refresh();
    } catch (err: any) {
      showToast(translate('거부 실패: {0}', { 0: err?.message || err }), 'error');
    }
  };

  return (
    <div
      style={{
        padding: 16,
        background: tokens.colors.surfaceCard,
        border: `1px solid ${tokens.colors.warning}`,
        borderRadius: tokens.radii.md,
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
        {translate('Root commands waiting for your approval: {0}', { 0: requests.length })}</div>
      <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginBottom: 12, lineHeight: 1.6 }}>
        {translate('Each command runs as root exactly as shown. Without a decision it expires and nothing runs.')}
        {requests.some((req) => !req.saved_password) && <>
          {' '}<Link to="/settings/password-manager" style={{ color: tokens.colors.accentLight }}>{translate('Save host passwords in the password manager')}</Link></>}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {requests.map((req) => (
          <div
            key={req.request_id}
            style={{
              padding: 10,
              border: `1px solid ${tokens.colors.border}`,
              borderRadius: tokens.radii.sm,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ fontSize: 12, color: tokens.colors.textSecondary, overflowWrap: 'anywhere' }}>
              {req.host_id && req.cli && req.session_id
                ? <Link to={sessionPath('', req.host_id, req.cli, req.session_id)} style={{ color: tokens.colors.accentLight, fontWeight: 700 }}>{whoOf(req)}</Link>
                : <strong>{whoOf(req)}</strong>} → <code>{hostOf(req)}</code>
            </div>
            <code
              style={{
                fontSize: 12,
                fontFamily: 'monospace',
                color: tokens.colors.textStrong,
                overflowWrap: 'anywhere',
                whiteSpace: 'pre-wrap',
              }}
            >
              sudo {posixCommandLine(req.command, req.args)}
            </code>
            <div style={{ fontSize: 11, color: tokens.colors.textSecondary, lineHeight: 1.5 }}>
              {req.reason}
            </div>
            {deciding?.request_id === req.request_id ? (
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <Input
                    type="password"
                    autoFocus
                    value={password}
                    placeholder={translate('{0} 의 sudo 비밀번호', { 0: hostOf(req) })}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPassword(e.target.value)}
                    onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                      if (e.key === 'Enter') void approve(req);
                    }}
                  />
                </div>
                <Button size="sm" variant="primary" onClick={() => void approve(req)} disabled={!password || busy}>
                  {busy ? translate('실행 중…') : translate('승인하고 실행')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setPassword('');
                    setDecidingId(null);
                  }}
                >
                  {translate('취소')}</Button>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {req.saved_password ? (
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => void approve(req)}>
                    {translate('Approve with the saved password')}</Button>
                ) : (
                  <Button size="sm" variant="primary" onClick={() => setDecidingId(req.request_id)}>
                    {translate('승인…')}</Button>
                )}
                <Button size="sm" variant="danger" onClick={() => deny(req)}>
                  {translate('거부')}</Button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── SudoPasswordModal — 일회용 sudo 비밀번호 입력 ────────────────────────────
//
// 입력한 비밀번호는 여기서만 존재한다. 제출하면 곧바로 **일회용 티켓**으로 바뀌고(서버
// 메모리, TTL 120초, 1회용) 이 컴포넌트의 상태는 비워진다. AWB 는 이 값을 어디에도
// 저장하지 않는다 — DB 에도, 브라우저에도, 로그에도. 소유자가 비밀번호 관리자에 이
// 호스트의 비밀번호를 저장해 두었으면 비워 두고 그것을 쓸 수 있다.
//
// 커맨드에 실려 나가는 것은 티켓 id 뿐이라, SSE 페이로드·커맨드 원장·활동 로그에
// 비밀번호가 남지 않는다. 매니저는 권한 상승이 실제로 필요한 순간에 그 id 로
// 서버에서 한 번만 당겨 간다.
function SudoPasswordModal({
  instanceId,
  hostId,
  hostname,
  target,
  onClose,
  onTicket,
}: {
  instanceId: string;
  hostId: string;
  hostname: string;
  target: { cli: string; bin: string; method: string };
  onClose: () => void;
  onTicket: (ticketId: string) => void;
}) {
  useLocale();
  const { showToast } = useToast();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let live = true;
    // 조회가 실패하면 저장된 것이 없는 것처럼 비밀번호를 묻는다.
    api.listSavedSudoHosts().then(({ host_ids }) => { if (live) setSaved(host_ids.includes(hostId)); }).catch(() => {});
    return () => { live = false; };
  }, [hostId]);

  const submit = async () => {
    if ((!password && !saved) || busy) return;
    setBusy(true);
    try {
      const { ticket_id } = await api.mintSudoTicket(instanceId, {
        ...(password ? { password } : { use_saved_password: true as const }),
        // scope 를 발급 시점에 못 박는다 — 티켓 id 가 새더라도 다른 설치본에
        // 쓸 수 없다.
        scope: { kind: 'cli_update', cli: target.cli, bin: target.bin },
      });
      // 성공하든 말든 화면에서 비밀번호를 즉시 지운다.
      setPassword('');
      onTicket(ticket_id);
    } catch (err: any) {
      setPassword('');
      showToast(translate('sudo 티켓 발급 실패: {0}', { 0: err?.message || err }), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={translate('sudo 비밀번호 — {0}', { 0: hostname })}
      maxWidth={520}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {translate('취소')}</Button>
          <Button variant="primary" onClick={submit} disabled={(!password && !saved) || busy}>
            {busy ? translate('확인 중…') : translate('업데이트')}
          </Button>
        </>
      }
    >
      <p style={{ margin: '0 0 10px 0', fontSize: 12, color: tokens.colors.textSecondary, lineHeight: 1.6, overflowWrap: 'anywhere' }}>
        {translate('{0} belongs to root, so updating it needs the sudo password.', { 0: target.bin })}
        {target.method && <><br />{translate('How it is updated: {0}', { 0: target.method })}</>}
      </p>
      <p style={{ margin: '0 0 12px 0', fontSize: 11, color: tokens.colors.textMuted, lineHeight: 1.6 }}>
        {translate('A password you type here is not saved. The host takes it once, and it expires after 120 seconds.')}</p>
      <Input
        type="password"
        autoFocus
        value={password}
        placeholder={saved ? translate('Leave empty to use the saved password') : translate('{0} 의 sudo 비밀번호', { 0: hostname })}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPassword(e.target.value)}
        onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
          if (e.key === 'Enter') void submit();
        }}
      />
    </Modal>
  );
}

// ─── InstalledCliVersions — 설치본 단위의 버전 + Update ────────────────────────
//
// InstanceDetail 과 같은 이유로 노출한다 — 이 패널의 잠금 규칙(최신/구버전/모름)
// 을 인스턴스 전체를 부팅하지 않고 직접 마운트해 검사하기 위해서다.
//
// 한 Runtime Host 에 같은 CLI 가 여러 벌 깔려 있는 것은 정상 구성이다(vLLM
// 백엔드용 두 번째 claude). 그러므로 화면의 단위는 CLI 가 아니라 설치본이고,
// 각 행은 자기 경로·버전·설치 방법을 갖는다. Update 는 그 경로를 명시해 보내므로
// "어느 것이 올라갈지" 가 눌러 보기 전에 결정돼 있다.
//
// 버튼 잠금은 삼항이다(utils/cliVersions): 최신이면 잠그고, 구버전이면 목표
// 버전을 보여주고, **최신을 모르면 잠그지 않는다** — 모른다고 잠그면 npm 조회가
// 실패한 호스트에서 올릴 길이 사라진다.
const EMPTY_SET: ReadonlySet<string> = new Set();

export function InstalledCliVersions({
  inst,
  pending,
  onUpdate,
  onUpdateAll,
  updateAllPending = false,
  onUpdateAdapter,
  adapterPending = EMPTY_SET,
  hideLabel = false,
}: {
  inst: AgentManagerInstance;
  /** 지금 올리는 중인 설치본 키 집합. 한 설치본의 진행이 다른 행을 잠그면 안 된다. */
  pending: ReadonlySet<string>;
  onUpdate: (cli: string, bin: string | undefined, needsSudo: boolean, method: string) => void;
  /** "전부 올리기". 무엇을 올릴지는 매니저가 자기 설치 열거로 정하므로 목록을 싣지 않는다. */
  onUpdateAll?: () => void;
  updateAllPending?: boolean;
  /** ACP 어댑터 하나 올리기(cli 단위). */
  onUpdateAdapter?: (cli: string) => void;
  /** 올리는 중인 어댑터(cli) 집합. */
  adapterPending?: ReadonlySet<string>;
  /** 제목 달린 섹션 안에 놓을 때는 자체 라벨을 끈다 — 같은 말이 두 줄 겹친다. */
  hideLabel?: boolean;
}) {
  useLocale();
  // 매니저가 설치본 목록을 보내면 그것이 진실이다. 안 보내면(구버전) cli_versions
  // 를 CLI 당 한 줄짜리 가짜 설치본으로 접어 같은 렌더 경로를 태운다.
  const installs: CliInstallEntry[] = inst.cli_installs?.length
    ? inst.cli_installs
    : Object.entries(inst.cli_versions ?? {}).map(([cli, version]) => ({
        cli,
        path: '',
        version,
        method: '',
        updatable: inst.cli_adapters.includes(cli),
        // 구버전 매니저는 이 값을 모른다. 모르면 묻지 않는다 — 어차피 그 매니저는
        // sudo 티켓을 쓸 줄 모르므로, 비밀번호를 받아 봐야 쓰이지 않는다.
        needs_sudo: false,
        // latest_version 은 일부러 넣지 않는다(undefined) — 이 합성 행은 CLI 단위
        // 값으로 접혀야 예전 동작이 그대로 유지된다.
        active: true,
      }));
  // 설치본이 없어도 어댑터 줄은 그린다 — 설치본 열거가 실패한 호스트에서 어댑터 Update 까지
  // 숨으면 안 된다(둘은 별개의 출처다).
  const hasAdapters = (inst.acp_adapters ?? []).some((a) => a.source !== 'builtin');
  if (installs.length === 0 && !hasAdapters) return null;

  const perCli = new Map<string, number>();
  for (const row of installs) perCli.set(row.cli, (perCli.get(row.cli) ?? 0) + 1);

  // 같은 CLI 중 이 호스트에서 가장 높은 버전. "최신" 이라는 라벨이 절대적 주장으로
  // 읽히지 않게 하려면 이게 필요하다 — snap 설치본은 **자기 채널 기준으로는** 최신일
  // 수 있지만, 바로 옆 줄에 더 높은 버전이 있는데 "최신" 이라고 쓰면 말이 안 된다
  // (rolf: 죽은 채널의 snap codex 0.114.0 vs 공식 npm 0.156.1).
  const newestPerCli = new Map<string, string>();
  for (const row of installs) {
    if (!row.version) continue;
    const best = newestPerCli.get(row.cli);
    if (!best || (compareCliVersionStrings(row.version, best) ?? 0) > 0) {
      newestPerCli.set(row.cli, row.version);
    }
  }

  const sorted = [...installs].sort(
    (a, b) => a.cli.localeCompare(b.cli) || Number(b.active) - Number(a.active) || a.path.localeCompare(b.path),
  );

  // 최신 버전은 CLI 가 아니라 **설치본**에 속한다. 매니저가 행마다 알려주면 그것을
  // 쓰고(snap/brew 는 null — npm 의 숫자를 들이대면 안 되는 채널이다), 아예 안 보내는
  // 구버전 매니저일 때만 CLI 단위 값으로 접는다.
  const latestFor = (row: CliInstallEntry): string | null =>
    row.latest_version !== undefined ? row.latest_version : inst.cli_latest_versions?.[row.cli] ?? null;
  // "전부 올리기" 를 켤지 정하는 규칙은 **행의 Update 버튼이 뜨는 규칙과 같아야 한다** —
  // 갈리면 버튼이 화면과 다른 것을 올린다고 말하게 된다.
  const updatableRows = sorted.filter(
    (row) => row.updatable && cliUpdateState(row.version, latestFor(row)) !== 'up-to-date',
  );
  // "전부" 에는 뒤처진 ACP 어댑터도 들어간다 — 매니저의 update_all_clis 가 같은 규칙으로 올린다.
  const behindAdapters = behindAcpAdapters(inst);

  return (
    <div style={{ gridColumn: '1 / -1' }}>
      {!hideLabel && (
        <dt style={{ color: tokens.colors.textMuted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          {translate('Installed CLI versions')}</dt>
      )}
      <dd style={{ margin: '4px 0 0', color: tokens.colors.textStrong, display: 'flex', flexDirection: 'column', gap: 4 }}>
        {sorted.map((row) => {
          // 최신 버전은 CLI 가 아니라 **설치본**에 속한다. 매니저가 행마다 알려주면
          // 그것을 쓴다(snap/brew 는 null — npm 의 숫자를 들이대면 안 되는 채널이다).
          // 구버전 매니저는 아예 안 보내므로(undefined) 그때만 CLI 단위 값으로 접는다.
          const latest = latestFor(row);
          const state = cliUpdateState(row.version, latest);
          const upToDate = state === 'up-to-date';
          // 자기 채널로는 최신인데 같은 호스트에 더 새 설치본이 있는 경우. 이때
          // "최신" 은 사실이지만 오해를 부른다 — 무엇 기준인지, 그리고 더 새 것이
          // 어디 있는지를 함께 말해야 운영자가 다음 행동을 정할 수 있다.
          const newestOnHost = newestPerCli.get(row.cli) ?? null;
          const superseded =
            upToDate &&
            Boolean(newestOnHost) &&
            (compareCliVersionStrings(newestOnHost, row.version) ?? 0) > 0;
          const newerRow = superseded
            ? sorted.find((r) => r.cli === row.cli && r.version === newestOnHost) ?? null
            : null;
          const supersededTitle = newerRow
            ? translate('이 설치본은 자기 배포 채널에서는 최신이지만, 같은 호스트의 ') +
              translate('{0} 이 {1} 으로 더 새롭습니다', { 0: newerRow.path || translate('다른 설치본'), 1: newerRow.version }) +
              `${newerRow.active ? translate(' (AWB 는 그쪽을 실행합니다)') : ''}. ` +
              translate('이 채널에서는 더 올라갈 곳이 없으므로, 쓰지 않는다면 지우는 편이 낫습니다.')
            : '';
          const key = row.path || row.cli;
          const busy = pending.has(key);
          // **이 행만** 잠근다. 예전엔 `pending !== null` 이라 다른 설치본까지 전부
          // 죽었고, ack 대기가 최대 4분이라 그동안 아무것도 못 눌렀다.
          const disabled = busy || upToDate;
          // 같은 CLI 가 한 벌뿐이면 경로는 소음이다 — 여러 벌일 때만 짚어 준다.
          const showPath = Boolean(row.path) && (perCli.get(row.cli) ?? 0) > 1;
          return (
            <span
              key={`${row.cli}:${key}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '2px 6px 2px 8px',
                border: `1px solid ${tokens.colors.border}`,
                borderRadius: tokens.radii.md,
                fontSize: 11,
                width: 'fit-content',
                maxWidth: '100%',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontFamily: 'monospace' }}>
                {row.cli} {row.version ?? translate('unknown')}
              </span>
              {state === 'outdated' && (
                <span style={{ fontWeight: 600, color: tokens.colors.success }}>→ {latest}</span>
              )}
              {upToDate && !superseded && <span style={{ color: tokens.colors.textMuted }}>{translate('최신')}</span>}
              {superseded && (
                <span style={{ color: tokens.colors.warning, fontWeight: 600 }} title={supersededTitle}>
                  {translate('뒤처짐 · 이 채널 최신')}</span>
              )}
              {row.active && (perCli.get(row.cli) ?? 0) > 1 && (
                <span
                  style={{ color: tokens.colors.textMuted }}
                  title={translate('지정 없이 spawn 하면 실행되는 설치본입니다.')}
                >
                  {translate('· 활성')}</span>
              )}
              {showPath && (
                <span style={{ fontFamily: 'monospace', color: tokens.colors.textMuted }}>{row.path}</span>
              )}
              {row.method && (
                <span style={{ color: tokens.colors.textMuted }} title={translate('이 설치본을 올리는 방법')}>
                  ({row.method})
                </span>
              )}
              {row.needs_sudo && (
                <span
                  style={{ color: tokens.colors.warning }}
                  title={translate('이 설치본은 root 소유라, Update 를 누르면 sudo 비밀번호를 한 번 묻습니다. 비밀번호는 저장되지 않습니다.')}
                >
                  {translate('🔒 sudo')}</span>
              )}
              {row.updatable && (
                <button
                  onClick={() => onUpdate(row.cli, row.path || undefined, row.needs_sudo, row.method)}
                  disabled={disabled}
                  style={{
                    padding: '2px 8px',
                    fontSize: 11,
                    fontWeight: 600,
                    background: 'transparent',
                    color: tokens.colors.textStrong,
                    border: `1px solid ${tokens.colors.border}`,
                    borderRadius: tokens.radii.sm,
                    cursor: busy ? 'wait' : disabled ? 'default' : 'pointer',
                    fontFamily: 'inherit',
                    opacity: disabled && !busy ? 0.5 : 1,
                  }}
                  title={
                    superseded
                      ? supersededTitle
                      : upToDate
                      ? translate('{0} 는 이 설치본의 배포 채널 기준 최신입니다 ({1}).', { 0: row.cli, 1: latest })
                      : translate('update_cli — {0} 를 올립니다', { 0: row.path || translate('이 장비의 {0}', { 0: row.cli }) }) +
                        `${row.method ? ` (${row.method})` : ''}` +
                        `${state === 'outdated' ? ` · ${row.version} → ${latest}` : translate(' · 최신 버전 확인 불가 — 눌러서 시도할 수 있습니다')}. ` +
                        translate('매니저는 재시작되지 않지만 이후 spawn 되는 에이전트·세션은 새 버전을 씁니다.')
                  }
                >
                  {busy ? translate('업데이트 중…') : translate('Update')}
                </button>
              )}
            </span>
          );
        })}
        {/* 한 번에 전부 올리기. 설치본마다 따로 누르던 것을 모아서 할 뿐이라 켜고 끄는
            규칙은 행 버튼과 같다(updatableRows). 무엇을 올릴지는 매니저가 자기 설치
            열거로 정하므로 여기서 목록을 실어 보내지 않는다 — 화면이 낡은 순간
            엉뚱한 설치본을 올리게 된다. */}
        <AcpAdapterVersions inst={inst} pending={adapterPending} onUpdate={onUpdateAdapter} />
        {onUpdateAll && updatableRows.length + behindAdapters.length > 0 && (
          <div style={{ marginTop: 6 }}>
            <button
              onClick={onUpdateAll}
              disabled={updateAllPending}
              style={{
                padding: '3px 10px',
                fontSize: 11,
                fontWeight: 700,
                background: 'transparent',
                color: tokens.colors.textStrong,
                border: `1px solid ${tokens.colors.border}`,
                borderRadius: tokens.radii.sm,
                cursor: updateAllPending ? 'wait' : 'pointer',
                fontFamily: 'inherit',
              }}
              title={
                translate('update_all_clis — 올릴 수 있는 설치본 {0}개', { 0: updatableRows.length }) +
                translate('{0}를 한 번에 올립니다 ', { 0: behindAdapters.length ? translate('와 뒤처진 ACP 어댑터 {0}개', { 0: behindAdapters.length }) : '' }) +
                `(${[...updatableRows.map((r) => r.cli), ...behindAdapters.map((a) => `${a.cli}-acp`)].join(', ')}). ` +
                translate('같은 설치 디렉터리를 공유하는 것끼리만 차례로 돌고 나머지는 동시에 올라갑니다. ') +
                translate('sudo 가 필요한 설치본은 건너뛰고 그렇다고 알려줍니다 — 그건 행의 Update 로 올리세요.')
              }
            >
              {updateAllPending ? translate('전부 업데이트 중…') : translate('전부 업데이트 ({0})', { 0: updatableRows.length + behindAdapters.length })}
            </button>
          </div>
        )}
      </dd>
    </div>
  );
}

/** 이 매니저가 `update_acp_adapter` 를 아는가. 모르는 매니저에 버튼을 내면 누를 때마다
 *  `unknown command` 로 거절된다(1.6.257 이하에서 실제로 그랬다). */
export function canUpdateAcpAdapters(inst: AgentManagerInstance): boolean {
  return (inst.manager_capabilities ?? []).includes('acp_adapter_update');
}

/** 이 호스트의 어댑터 중 최신보다 뒤처진 것(최신을 모르면 넣지 않는다 — "모름" ≠ "뒤처짐").
 *  매니저가 어댑터 업데이트를 지원하지 않으면 비어 있다 — "전부 업데이트" 가 올릴 수 없는 것을
 *  세면 안 된다. */
export function behindAcpAdapters(inst: AgentManagerInstance): AcpAdapterReport[] {
  if (!canUpdateAcpAdapters(inst)) return [];
  return (inst.acp_adapters ?? []).filter((a) => {
    if (a.source !== 'managed' && a.source !== 'bundled') return false;
    const latest = (a.package && inst.acp_adapter_latest_versions?.[a.package]) || null;
    return !!(a.version && latest && cliUpdateState(a.version, latest) === 'outdated');
  });
}

/**
 * ACP 어댑터 버전 — 세션의 모델 목록·capability 를 **실제로** 정하는 값.
 *
 * 어댑터는 모델 id 를 자기 번들에 하드코딩한다. 그래서 CLI 를 최신으로 올려도 어댑터가
 * 뒤처지면 새 모델을 세션에서 고를 수 없다(2026-10-01: claude-agent-acp 0.79.0 이 세 호스트에서
 * 조용히 5버전 썩어 Opus 5.5 가 세션에 안 떴다).
 *
 * **Update 는 `update_acp_adapter` 다** — 매니저 홈에 최신을 설치하고 해석이 홈 설치본과 매니저
 * 번들본 중 더 새 것을 쓴다. 전역 `npm i -g` 로는 안 된다(번들본이 PATH 보다 앞이다). 이미 열린
 * 세션은 옛 어댑터 프로세스를 그대로 쓰므로 새 세션이나 세션 Restart 부터 적용된다.
 */
function AcpAdapterVersions({
  inst,
  pending,
  onUpdate,
}: {
  inst: AgentManagerInstance;
  pending: ReadonlySet<string>;
  onUpdate?: (cli: string) => void;
}) {
  useLocale();
  const rows = (inst.acp_adapters ?? []).filter((a) => a.source !== 'builtin');
  if (rows.length === 0) return null;
  const latestOf = (pkg: string | null): string | null =>
    (pkg && inst.acp_adapter_latest_versions?.[pkg]) || null;
  const supported = canUpdateAcpAdapters(inst);
  return (
    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
      <div style={{ fontSize: 10.5, color: tokens.colors.textMuted }}>
        {translate('ACP 어댑터 — 세션의 모델 목록을 정합니다')}</div>
      {!supported && onUpdate && (
        <div data-acp-adapter-unsupported style={{ fontSize: 10.5, color: tokens.colors.warning }}>
          {translate('이 매니저(v')}{inst.plugin_version}{translate(')는 어댑터 업데이트를 지원하지 않습니다 — 매니저를 먼저 업데이트하세요.')}</div>
      )}
      {rows.map((a) => {
        const latest = latestOf(a.package);
        const state = a.version && latest ? cliUpdateState(a.version, latest) : null;
        const behind = state === 'outdated';
        const upToDate = state === 'up-to-date';
        const busy = pending.has(a.cli);
        // 올릴 수 있는 것은 패키지 어댑터뿐이다 — env 로 고정한 것(override)은 AWB 가 손대면 안 된다.
        const updatable = !!a.package && a.source !== 'override';
        return (
          <div
            key={`${a.cli}:${a.package ?? ''}`}
            data-acp-adapter={a.cli}
            style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: tokens.colors.textSecondary }}
          >
            <span style={{ fontWeight: 600 }}>{a.cli}</span>
            <span style={{ fontFamily: 'monospace' }}>{a.version ?? translate('버전 미상')}</span>
            {behind && (
              <span style={{ color: tokens.colors.warning }} title={translate('npm 최신 {0}', { 0: latest })}>
                → {latest} {translate('뒤처짐')}</span>
            )}
            {upToDate && <span style={{ color: tokens.colors.textMuted }}>{translate('(최신)')}</span>}
            <span
              style={{ color: a.source === 'bundled' || a.source === 'managed' ? tokens.colors.textMuted : tokens.colors.warning }}
              title={
                a.source === 'managed'
                  ? translate('운영자가 올린 어댑터(매니저 홈)를 쓰고 있습니다 — 매니저 번들본보다 새 버전입니다.')
                  : a.source === 'bundled'
                  ? translate('매니저와 함께 설치된 어댑터를 쓰고 있습니다.')
                  : a.source === 'path'
                  ? translate('장비에 전역 설치된 어댑터를 쓰고 있습니다 — 이 매니저는 어댑터를 번들하지 않는 구버전입니다.')
                  : a.source === 'npx'
                  ? translate('설치돼 있지 않아 실행할 때마다 npx 로 당겨옵니다.')
                  : translate('운영자가 AWB_ACP_COMMAND 로 어댑터 명령을 고정했습니다 — 버전은 AWB 가 알 수 없습니다.')
              }
            >
              ({a.source})
            </span>
            {updatable && onUpdate && supported && (
              <button
                onClick={() => onUpdate(a.cli)}
                disabled={busy || upToDate}
                style={{
                  padding: '2px 8px',
                  fontSize: 11,
                  fontWeight: 600,
                  background: 'transparent',
                  color: tokens.colors.textStrong,
                  border: `1px solid ${tokens.colors.border}`,
                  borderRadius: tokens.radii.sm,
                  cursor: busy ? 'wait' : upToDate ? 'default' : 'pointer',
                  fontFamily: 'inherit',
                  opacity: upToDate && !busy ? 0.5 : 1,
                }}
                title={
                  upToDate
                    ? translate('{0} 는 최신입니다 ({1}).', { 0: a.package, 1: latest })
                    : translate('update_acp_adapter — {0} 를 최신으로 올립니다', { 0: a.package }) +
                      `${latest ? ` (${a.version} → ${latest})` : translate(' (최신 버전 확인 불가 — 눌러서 시도할 수 있습니다)')}. ` +
                      translate('매니저 홈에 설치하므로 매니저는 재시작되지 않습니다. 이미 열린 세션은 Restart 해야 새 어댑터를 씁니다.')
                }
              >
                {busy ? translate('업데이트 중…') : translate('Update')}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ─── UpdateFailureBadge — 업데이트 시도 실패 사유. 실패한 버전만 스킵하고 새 버전
// 오퍼는 막지 않으므로, 이 배지는 "왜 저 버전이 안 뜨나"의 답이다. 핀이 없으면(구버전
// 매니저) 아무것도 그리지 않는다. 핀 해제는 호스트의 핀 파일 삭제(사람만).
function UpdateFailureBadge({ inst }: { inst: AgentManagerInstance }) {
  useLocale();
  const badge = updateFailureBadge(inst);
  if (!badge) return null;
  return (
    <span
      style={{ marginLeft: 8, fontSize: 11, color: tokens.colors.warning }}
      title={badge.title}
    >
      ⚠ {badge.label}
    </span>
  );
}

// ─── ManagerVersionBadge — `→ vX.Y.Z available` next to the manager version when a newer build is
// published (`newer`, runtime/managerVersions.ts — the same answer as the host list and the menu dot),
// and why the version is unknown or fixed otherwise. A pre-update manager (no UpdateChecker fields in
// the heartbeat) shows only what another host knows, so we don't gaslight operators on instances that
// genuinely don't ship the self-update path.
function ManagerVersionBadge({ inst, newer }: { inst: AgentManagerInstance; newer: string | null }) {
  useLocale();
  // Operator pinned this build (AWB_AGENT_MANAGER_UPDATE_CHANNEL=off) — the
  // checker is deliberately idle and never asks npm, so no other badge would be honest.
  if (inst.update_channel === 'off') {
    return (
      <span
        style={{ marginLeft: 8, fontSize: 11, color: tokens.colors.textMuted }}
        title={translate('Auto-update is off (AWB_AGENT_MANAGER_UPDATE_CHANNEL=off) — this build is pinned.')}
      >
        {translate('(pinned)')}</span>
    );
  }
  const canUpdate = inst.install_mode === 'npm-global' && newer !== inst.update_skipped_version;
  const available = newer && (
    <span
      data-testid="manager-version-available"
      style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, color: tokens.colors.update }}
      title={
        translate('Latest on the {0} npm channel: v{1}. ', { 0: inst.update_channel || 'latest', 1: newer }) +
        (canUpdate ? translate('Use the Update button to reinstall (npm i -g) + restart.') : '')
      }
    >
      {translate('→ v')}{newer} {translate('available')}</span>
  );
  // undefined === pre-update manager: it reports nothing else to explain.
  if (inst.update_available === undefined) return available || null;
  // The host could not read the newest version: npm is missing or did not answer
  // ('unknown', null with an error), or the registry failed. The button beside
  // this badge still lets the user try.
  if (!inst.latest_version && (inst.install_mode === 'unknown' || inst.update_last_error)) {
    return (
      <>
        {available}
        <span
          style={{ marginLeft: 8, fontSize: 11, color: tokens.colors.warning }}
          title={
            inst.update_last_error
              ? translate('Self-update checker error: {0}', { 0: inst.update_last_error })
              : translate('This host could not check for updates. You can still try.')
          }
        >
          {translate('(update check failed)')}</span>
      </>
    );
  }
  // The first check has not finished; the button says "checking".
  if (!inst.latest_version && (inst.install_mode === 'npm-global' || inst.install_mode === null)) return available || null;
  // npm-global is the only auto-updatable install (the Update button runs
  // `npm i -g`). The retired 'git' mode from a manager that hasn't updated yet, or
  // a manager too old to report install_mode at all, gets the "manual updates only"
  // hint instead.
  if (inst.install_mode !== 'npm-global') {
    return (
      <>
        {available}
        <span
          style={{ marginLeft: 8, fontSize: 11, color: tokens.colors.textMuted }}
          title={translate('This manager can\'t auto-update — upgrade it manually with npm i -g --ignore-scripts awb-agent-manager@latest.')}
        >
          {translate('(manual updates only)')}</span>
      </>
    );
  }
  if (available) return available;
  return (
    <span
      style={{ marginLeft: 8, fontSize: 11, color: tokens.colors.textMuted }}
      title={
        inst.update_last_checked_at
          ? translate('Up to date as of {0}', { 0: inst.update_last_checked_at })
          : translate('Update checker has not yet completed its first poll')
      }
    >
      {translate('(up to date)')}</span>
  );
}
