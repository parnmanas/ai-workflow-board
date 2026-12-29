import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useNotifications } from '../contexts/NotificationContext';
import { useToast } from '../contexts/ToastContext';
import { api } from '../api';
import type { AgentSessionUpdateEvent, AgentSessionHost, AgentSessionSummary, ChatRoomListItem, VoiceOperator } from '../types';
import { tokens, alpha } from '../tokens';
import type { ActivityView } from '../activity';
import { NavBadge } from './common/NavBadge';
import { ActivityDot } from './common/ActivityIndicator';
import {
  SIDEBAR_ROOMS_BASE_COUNT,
  nextVisibleCount,
  nextVisibleRoomCount,
  paginateSidebarItems,
  paginateSidebarRooms,
} from './sidebarRoomsPaging';
import {
  activeWorkGroupKey,
  buildTicketsNavItem,
  buildWorkNavGroups,
  type WorkNavGroup,
  type WorkNavGroupKey,
} from './workNavigation';
import { useWorkNavLists } from '../hooks/useWorkNavLists';
import { useAgentSessionsNav } from '../hooks/useAgentSessionsNav';
import { useOutdatedManagers } from '../runtime/useOutdatedManagers';
import { useMarketingInbox } from '../hooks/useMarketingInbox';
import { useReportTopics } from '../reports/useReportTopics';
import { buildReportNavGroup, NEW_REPORT_TOPIC_PATH } from '../reports/logic';
import LanguageSelect from './LanguageSelect';
import { useRoomActivity } from '../hooks/useRoomActivity';
import { sessionActivity } from '../activity';
import { groupSessionsByCwd, SessionListUpdates, sessionPath, splitRecentCwdGroups, splitRecentSessions, upsertSessionInGroups, type CwdGroup } from './sessions/sessionList.logic';
import { operatorForSession, useVoiceOperators } from '../voice/operator';
import { useWakeState } from '../voice/wakeState';
import WakeToggle from '../voice/WakeToggle';
import { runtimeLabel, sessionDisplayTitle } from './sessions/sessionTranscript.logic';
import { useBoardStream, useBoardStreamEvent } from '../contexts/BoardStreamContext';

import { loadSidebarFold, saveSidebarFold } from './sidebarFold';
import { CompanyPicker, companyPath, useBusinessCompany } from './business/CompanyContext';
import { useWorkspace } from '../modes/WorkspaceContext';
import { KEEP_FRAME, navItemVisible } from '../modes/registry';
import { settingsGroupForPath, visibleSettingsGroups, type SettingsDestination } from '../modes/settingsMap';

/** 호스트 세션 목록이 실패했을 때 다시 묻는 간격·횟수 — 매니저가 서버 재시작 뒤 다시 붙는 데 걸리는 시간을 덮는다. */
const SESSION_LIST_RETRY_MS = 5_000;
const SESSION_LIST_RETRY_MAX = 6;

interface SidebarProps {
  overlay: boolean;
  isOpen: boolean;
  onClose: () => void;
  accountId: string | null;
  rooms: ChatRoomListItem[];
  roomsLoading: boolean;
  containerRef?: React.Ref<HTMLElement>;
}

type SessionListHost = Pick<AgentSessionHost, 'manager_id' | 'clis'> & { accountId?: string };

function operatorSessionStatus(groups: CwdGroup[] | undefined, operator: VoiceOperator) {
  for (const group of groups ?? []) {
    const session = group.sessions.find(row => row.cli === operator.cli && row.session_id === operator.session_id);
    if (session) return session.live_status;
  }
}

interface NavItem {
  key: string;
  path: string;
  label: string;
  icon: string;
  badge?: number;
  /** What the badge number means, for the tooltip / screen reader. */
  badgeLabel?: string;
  /** A dot instead of a number: managers with a newer version waiting. The text says which. */
  updateHint?: string;
  exact?: boolean;
  /** 경로 접두사 규칙으로 판정할 수 없을 때 모델이 계산한 active 를 그대로 쓴다. */
  active?: boolean;
  /** 이름이 길어 말줄임될 때 전체 이름을 보여줄 툴팁. */
  title?: string;
  /** Router state for the navigation (KEEP_FRAME keeps the current workspace frame). */
  state?: unknown;
  /** 이 행이 지금 돌고 있나 — 공용 진행 점(src/activity.ts). */
  activity?: ActivityView;
  /** A quiet word after the label (a shared report topic says "Shared"). */
  tag?: string;
}

function roomDisplayName(room: ChatRoomListItem): string {
  if (room.type === 'dm') return room.name || room.dm_partner_name || translate('Direct Message');
  return room.name || translate('Unnamed Group');
}

/**
 * A tile's glyph. Pictographs (🎙 💬 🔒 🛡) are drawn without colour so they sit with the letters and
 * monochrome symbols of the other rows — colour emoji fonts would otherwise make a few tiles stand out.
 */
function TileGlyph({ icon }: { icon: React.ReactNode }) {
  if (typeof icon === 'string' && /\p{Extended_Pictographic}/u.test(icon) && !/^[\u2190-\u2BFF]\uFE0E?$/u.test(icon)) {
    return <span style={{ filter: 'grayscale(1)', opacity: 0.8, fontSize: 12, lineHeight: 1 }}>{icon}</span>;
  }
  return <>{icon}</>;
}

/** Up to two initials of a name — the icon of every nested list row (operators, chat rooms, teams, missions). */
function nameInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join('')
    .toUpperCase() || '#';
}

export default function Sidebar({
  overlay,
  isOpen,
  onClose,
  accountId,
  rooms,
  roomsLoading,
  containerRef,
}: SidebarProps) {
  useLocale();
  const { user, availableAccounts, hasPermission } = useAuth();
  const { counts, countsLoaded, markAllTicketsReadLocal } = useNotifications();
  const { showToast } = useToast();
  const { teams, missions, teamsLoading, missionsLoading } = useWorkNavLists(accountId);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  // WORK 최상위 메뉴별 접기/펼치기. 기본은 모두 펼침 — 어느 메뉴 하나만 다르게
  // 동작하지 않도록 세 그룹이 같은 state 모양을 쓴다.
  // OPERATORS 목록도 같은 모양으로 접는다(키 'operators').
  // Settings groups use the same map (`settings:<area>`); unlike the others they start folded unless the
  // current screen is inside them.
  const [collapsedGroups, setCollapsedGroups] = React.useState<Partial<Record<string, boolean>>>(
    // 저장본에서 복원한다. `foldInit` 는 아래에서 선언되므로 여기서 직접 읽는다 —
    // useState 초기화 함수는 최초 렌더에 한 번만 돈다.
    () => loadSidebarFold().groups as Partial<Record<string, boolean>>,
  );
  const [visibleGroupCounts, setVisibleGroupCounts] = React.useState<Partial<Record<WorkNavGroupKey, number>>>({});
  const [visibleRoomCount, setVisibleRoomCount] = React.useState(SIDEBAR_ROOMS_BASE_COUNT);
  const [markingAllTicketsRead, setMarkingAllTicketsRead] = React.useState(false);

  // 사이드바 폴드 상태 — 저장본에서 초기화한다. **접기 지점은 빠짐없이 여기서
  // 복원된다**; 하나라도 빠지면 그 메뉴만 새로고침마다 펼쳐져 돌아온다(실제로
  // Teams/Orchestrations 와 호스트 아래 작업 폴더가 그랬다).
  const [foldInit] = React.useState(loadSidebarFold);
  const [sessionsCollapsed, setSessionsCollapsed] = React.useState(() => foldInit.sessions);
  const [chatsCollapsed, setChatsCollapsed] = React.useState(() => foldInit.chats);
  const [sectionCollapsed, setSectionCollapsed] = React.useState<Record<string, boolean>>(() => foldInit.sections);
  const [collapsedHosts, setCollapsedHosts] = React.useState<Set<string>>(() => new Set(foldInit.hosts));
  const [collapsedHostCwds, setCollapsedHostCwds] = React.useState<Set<string>>(() => new Set(foldInit.hostCwds));
  const [expandedOlderCwds, setExpandedOlderCwds] = React.useState<Set<string>>(() => new Set(foldInit.olderCwds));
  // 3일보다 오래된 작업 폴더를 펼쳐 둔 호스트. 세션 행과 같은 창을 쓴다(splitRecentCwdGroups).
  const [expandedOlderHosts, setExpandedOlderHosts] = React.useState<Set<string>>(() => new Set(foldInit.olderHosts));
  const [hostSessions, setHostSessions] = React.useState<Record<string, { groups: CwdGroup[]; loading: boolean; loaded: boolean }>>({});
  const requestedClisByHost = React.useRef(new Map<string, readonly string[]>());

  // 계정 전체 "모두 읽음" (티켓 628f4b39) — Tickets 페이지의 배너와 같은
  // 동작(서버 upsert 먼저, 그다음 로컬 배지).
  const handleMarkAllTicketsRead = async () => {
    setMarkingAllTicketsRead(true);
    try {
      await api.markAllTicketsRead();
      markAllTicketsReadLocal();
      showToast(translate('읽지 않은 티켓 코멘트를 모두 읽음으로 표시했습니다'), 'success');
    } catch (err: any) {
      showToast(err?.message || translate('읽음 처리에 실패했습니다'), 'error');
    } finally {
      setMarkingAllTicketsRead(false);
    }
  };

  const basePath = '';
  // Agent Session(CLI 직접 세션) — Chat 위에 오는 주 작업 표면. 행은 (Runtime Host × CLI)
  // 이고 세션 자체는 그 장비에 있다. 권한이 없는 사용자에겐 섹션을 그리지 않는다.
  const canUseSessions = hasPermission('agent_sessions.use');
  // Marketing(docs/marketing.md) — 캠페인 운영(manage) 또는 지출 승인(approve_spend) 중 하나면 행을 그린다.
  const selection = useBusinessCompany();
  const company = selection?.company;
  const canUseMarketing = hasPermission('marketing.manage') || hasPermission('marketing.approve_spend');

  // Operators(이름 붙은 Agent Session) — 등록돼 있으면 맨 위에서 어디서든 바로 연다. 머리의 스위치가
  // 음성 지원("헤이 <이름>" 듣기 + 답 낭독)을 켠다(docs/voice-operator.md "음성 지원 · 잠들기").
  const operators = useVoiceOperators(canUseSessions && hasPermission('voice.use'));
  const wake = useWakeState();
  const { hosts: sessionHosts, loading: sessionHostsLoading } = useAgentSessionsNav(canUseSessions && accountId ? accountId : null);
  const sessionListHosts = React.useMemo(() => {
    const hosts = new Map<string, SessionListHost>();
    // Operators may belong to another owned account, outside the current account's host tree.
    for (const op of operators) {
      if (!op.account_id || op.account_id === accountId || !availableAccounts.some(account => account.id === op.account_id)) continue;
      const host = hosts.get(op.manager_id);
      if (!host) hosts.set(op.manager_id, { manager_id: op.manager_id, clis: [op.cli], accountId: op.account_id });
      else if (!host.clis.includes(op.cli)) host.clis.push(op.cli);
    }
    for (const host of sessionHosts) hosts.set(host.manager_id, host);
    return hosts;
  }, [sessionHosts, operators, accountId, availableAccounts]);

  // 다른 사용자로 로그인할 때만 목록과 세션 캐시를 초기화한다.
  React.useEffect(() => {
    setVisibleRoomCount(SIDEBAR_ROOMS_BASE_COUNT);
    setVisibleGroupCounts({});
    // 폴드 상태는 localStorage에 유지한다.
    requestedClisByHost.current.clear();
    pendingHostReloadRef.current.clear();
    lastGoodByCliRef.current = {};
    for (const retry of Object.values(retryRef.current)) if (retry.timer !== null) window.clearTimeout(retry.timer);
    retryRef.current = {};
    setHostSessions({});
  }, [user?.id]);

  const isPathActive = (path: string): boolean =>
    location.pathname === path || location.pathname.startsWith(`${path}/`);

  const handleNavClick = (path: string, state?: unknown) => {
    if (!path) return;
    navigate(path, state === undefined ? undefined : { state });
    if (overlay) onClose();
  };

  // 작업 공간(docs/app-modes.md) — 왼쪽 메뉴의 첫 묶음은 지금 작업 공간의 메뉴다. 항목·순서·권한은
  // src/modes/registry.ts 하나에서 온다. 행을 그리지 않는 것은 편의일 뿐이고, 각 화면과 API 는
  // 자기 권한 검사를 그대로 한다.
  const { workspace } = useWorkspace();
  const pendingSelection = hasPermission('business.manage') && selection?.companies === null;
  const marketingPending = useMarketingInbox(canUseMarketing && workspace.id === 'business' && !pendingSelection, company?.id).summary?.total ?? 0;
  const workspaceItems = workspace.nav.filter((item) => navItemVisible(item, hasPermission));
  // Reports (docs/reports.md): the user's own topics and those shared with them — read only in the Assistant.
  const reportTopicsNav = useReportTopics(accountId, workspace.id === 'assistant');
  const [visibleReportCount, setVisibleReportCount] = React.useState(SIDEBAR_ROOMS_BASE_COUNT);
  // 공통 설정 — 어느 작업 공간에서나 같은 자리. 지금 보고 있는 묶음만 하위 화면을 편다.
  const settingsGroups = visibleSettingsGroups(hasPermission);
  const activeSettingsGroup = settingsGroupForPath(location.pathname);
  const outdatedManagers = useOutdatedManagers(hasPermission('admin.access'), accountId);
  const managerUpdateHint = outdatedManagers.length > 0
    ? { updateHint: translate('Manager update available: {0}', { 0: outdatedManagers.join(', ') }) }
    : {};
  const settingsBadge = (badge?: SettingsDestination['badge']): Pick<NavItem, 'badge' | 'badgeLabel' | 'updateHint'> => {
    if (badge === 'pendingUsers') return { badge: counts.pendingUsers, badgeLabel: translate('승인 대기 중인 가입 요청 {0}건', { 0: counts.pendingUsers }) };
    if (badge === 'agentErrors') return { badge: counts.agentErrors, badgeLabel: translate('마지막 확인 이후 새 에러 로그 {0}건', { 0: counts.agentErrors }) };
    if (badge === 'managerUpdates') return managerUpdateHint;
    return {};
  };

  const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  // 호스트 세션 목록 로드. **실패를 "세션 없음" 으로 바꾸지 않는다** — 서버 재시작 직후처럼 매니저가
  // 아직 다 붙지 않았을 때 목록 요청은 실패(host_offline·timeout)하는데, 예전에는 그 실패를 빈 목록으로
  // 저장하고 다시 묻지 않아서 그 호스트의 세션이 사이드바에서 사라진 채 남았다(운영 보고 2026-10-02).
  // 실패한 CLI 는 마지막으로 받은 목록을 유지하고, 잠시 뒤 다시 묻는다(횟수 제한).
  const sessionUpdatesRef = React.useRef(new SessionListUpdates());
  const lastGoodByCliRef = React.useRef<Record<string, Record<string, AgentSessionSummary[]>>>({});
  const loadSeqRef = React.useRef<Record<string, number>>({});
  const retryRef = React.useRef<Record<string, { timer: number | null; attempts: number }>>({});
  const sessionHostsRef = React.useRef(sessionListHosts);
  sessionHostsRef.current = sessionListHosts;
  const loadHostSessionsRef = React.useRef<(host: SessionListHost, fresh?: boolean) => Promise<void>>(async () => {});
  const loadHostSessions = React.useCallback(async (host: SessionListHost, fresh = true) => {
    const { manager_id: managerId } = host;
    requestedClisByHost.current.set(managerId, host.clis);
    const seq = (loadSeqRef.current[managerId] ?? 0) + 1;
    loadSeqRef.current[managerId] = seq;
    const retry = retryRef.current[managerId] ?? { timer: null, attempts: 0 };
    retryRef.current[managerId] = retry;
    if (retry.timer !== null) {
      window.clearTimeout(retry.timer);
      retry.timer = null;
    }
    // 새 계기(펼침·매니저 재접속·스트림 재연결)는 재시도 횟수를 새로 센다.
    if (fresh) retry.attempts = 0;
    setHostSessions((prev) => ({
      ...prev,
      [managerId]: { groups: prev[managerId]?.groups ?? [], loading: true, loaded: prev[managerId]?.loaded ?? false },
    }));
    const checkpoint = sessionUpdatesRef.current.checkpoint();
    const lastGood = lastGoodByCliRef.current[managerId] ?? {};
    const byCliMap: Record<string, AgentSessionSummary[]> = {};
    let failed = false;
    await Promise.all(host.clis.map(async (cli) => {
      try {
        const list = await api.listHostSessions(managerId, cli, host.accountId);
        byCliMap[cli] = Array.isArray(list) ? list : [];
      } catch {
        failed = true;
        byCliMap[cli] = lastGood[cli] ?? [];
      }
    }));
    // 그 사이 더 새 로드가 시작됐으면 그 결과를 기다린다(늦게 온 옛 응답이 덮지 않게).
    if (loadSeqRef.current[managerId] !== seq) return;
    for (const cli of host.clis) {
      // The last-good cache also receives SSE; only updates during this request need overlaying.
      byCliMap[cli] = sessionUpdatesRef.current.merge(managerId, cli, byCliMap[cli] ?? [], checkpoint);
    }
    lastGoodByCliRef.current[managerId] = { ...lastGood, ...byCliMap };
    setHostSessions((prev) => ({ ...prev, [managerId]: { groups: groupSessionsByCwd(byCliMap), loading: false, loaded: true } }));
    if (failed && retry.attempts < SESSION_LIST_RETRY_MAX) {
      retry.attempts += 1;
      retry.timer = window.setTimeout(() => {
        retry.timer = null;
        const latest = sessionHostsRef.current.get(managerId);
        if (latest) void loadHostSessionsRef.current(latest, false);
        else pendingHostReloadRef.current.add(managerId);
      }, SESSION_LIST_RETRY_MS);
    }
  }, []);
  loadHostSessionsRef.current = loadHostSessions;

  // 다시 물어야 하는데 호스트가 아직 목록에 없는 매니저 — 목록에 나타나는 순간 로드한다.
  const pendingHostReloadRef = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    for (const host of sessionListHosts.values()) {
      if (!pendingHostReloadRef.current.delete(host.manager_id)) continue;
      if (requestedClisByHost.current.has(host.manager_id)) void loadHostSessions(host);
    }
  }, [sessionListHosts, loadHostSessions]);

  React.useEffect(() => () => {
    for (const retry of Object.values(retryRef.current)) if (retry.timer !== null) window.clearTimeout(retry.timer);
  }, []);

  /** 이미 불러온 적 있는 호스트를 다시 묻는다. 지금 목록에 없으면 나타날 때 묻는다. */
  const reloadAttemptedHost = React.useCallback((managerId: string) => {
    if (!requestedClisByHost.current.has(managerId)) return;
    const host = sessionHostsRef.current.get(managerId);
    if (host) void loadHostSessions(host);
    else pendingHostReloadRef.current.add(managerId);
  }, [loadHostSessions]);

  // 이 브라우저의 SSE 가 끊겼다 다시 붙으면(대개 서버 재시작) 그 사이의 매니저 재접속 이벤트를 놓쳤을 수
  // 있다 — 불러온 적 있는 호스트를 모두 다시 묻는다. 첫 연결(false→true)은 끊김이 아니다.
  const { isConnected: streamConnected } = useBoardStream();
  const streamStateRef = React.useRef({ was: false, ever: false });
  React.useEffect(() => {
    const st = streamStateRef.current;
    const reconnected = streamConnected && !st.was && st.ever;
    st.was = streamConnected;
    if (streamConnected) st.ever = true;
    if (!reconnected) return;
    for (const managerId of requestedClisByHost.current.keys()) reloadAttemptedHost(managerId);
  }, [streamConnected, reloadAttemptedHost]);

  // 라이브 상태 갱신 — 세션 페이지가 받는 것과 같은 driver 전용 SSE. 목록을 다시 묻지 않고
  // 그 자리에서 반영한다. **이미 있는 행은 고치고, 처음 보는 세션은 넣는다** — 방금 만든
  // 세션이 사이드바에 바로 뜨는 경로가 이것이다(서버는 열리는 즉시 reason:'opened' 로 쏜다).
  // 예전에는 있는 행만 고쳐서, 새 세션은 새로고침하거나 그 호스트 목록을 다시 부를 때까지
  // 보이지 않았다.
  useBoardStreamEvent('agent_session_update', React.useCallback((data: AgentSessionUpdateEvent) => {
    const live = data?.session;
    if (!live || !sessionUpdatesRef.current.record(live)) return;
    const cache = lastGoodByCliRef.current[live.manager_id];
    if (cache) cache[live.cli] = sessionUpdatesRef.current.merge(live.manager_id, live.cli, cache[live.cli] ?? [], sessionUpdatesRef.current.checkpoint() - 1);
    setHostSessions((prev) => {
      const entry = prev[live.manager_id];
      // Keep live operator dots current during the first list request. The host tree
      // continues to show its loading state until the complete list arrives.
      if (!entry) return prev;
      const groups = upsertSessionInGroups(entry.groups, {
        cli: live.cli,
        session_id: live.session_id,
        cwd: live.cwd,
        title: live.title,
        updated_at: live.updated_at,
        live_status: live.status,
      });
      return { ...prev, [live.manager_id]: { ...entry, groups } };
    });
  }, []));
  // 매니저가 재시작하거나 사라지면(인스턴스 등록/제거) 그 장비의 목록을 다시 묻는다 — 프로세스가 전부
  // 죽었으므로 예전 dot 은 전부 틀린 값이다. 30초 하트비트 갱신(action 'updated')은 무시한다.
  // 호스트 목록(useAgentSessionsNav)도 같은 이벤트로 다시 받아 오므로, 방금 붙은 매니저가 아직 이
  // 렌더의 목록에 없을 수 있다 — 그때는 목록에 나타날 때 묻는다(예전에는 여기서 조용히 건너뛰었다).
  useBoardStreamEvent('agent_instance_update', React.useCallback((data: any) => {
    const action = data?.action;
    const managerId = data?.instance?.agent_id;
    if ((action !== 'registered' && action !== 'removed') || typeof managerId !== 'string') return;
    reloadAttemptedHost(managerId);
  }, [reloadAttemptedHost]));

  // Operators share the session list and its live updates even when the host tree is folded.
  React.useEffect(() => {
    if (!canUseSessions || !accountId) return;
    for (const host of sessionListHosts.values()) {
      const folded = sessionsCollapsed || collapsedHosts.has(host.manager_id);
      const clis = folded ? host.clis.filter(cli => operators.some(op => op.manager_id === host.manager_id && op.cli === cli)) : host.clis;
      const requested = requestedClisByHost.current.get(host.manager_id);
      if (!clis.length || clis.every(cli => requested?.includes(cli))) continue;
      void loadHostSessions({ ...host, clis });
    }
  }, [sessionsCollapsed, canUseSessions, accountId, sessionListHosts, collapsedHosts, operators, loadHostSessions]);

  const toggleHostSessions = React.useCallback((host: AgentSessionHost) => {
    setCollapsedHosts((prev) => {
      const next = new Set(prev);
      if (next.has(host.manager_id)) {
        next.delete(host.manager_id);
      } else {
        next.add(host.manager_id);
      }
      return next;
    });
  }, []);

  // 폴드 상태 저장. **접기 지점을 추가하면 이 객체와 의존성 배열에도 넣어야 한다** —
  // 빠뜨리면 그 메뉴만 저장되지 않고, 화면에서는 접히는데 새로고침하면 돌아온다.
  // `sidebar-fold-persistence.test.mjs` 가 이 목록과 복원 목록을 맞춰 본다.
  React.useEffect(() => {
    saveSidebarFold({
      sessions: sessionsCollapsed,
      chats: chatsCollapsed,
      sections: sectionCollapsed,
      groups: collapsedGroups as Record<string, boolean>,
      hosts: Array.from(collapsedHosts),
      hostCwds: Array.from(collapsedHostCwds),
      olderCwds: Array.from(expandedOlderCwds),
      olderHosts: Array.from(expandedOlderHosts),
    });
  }, [
    sessionsCollapsed, chatsCollapsed, sectionCollapsed, collapsedGroups,
    collapsedHosts, collapsedHostCwds, expandedOlderCwds, expandedOlderHosts,
  ]);

  const toggleSection = React.useCallback((key: string) => {
    setSectionCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const toggleCwd = React.useCallback((cwdKey: string) => {
    setCollapsedHostCwds((prev) => {
      const next = new Set(prev);
      if (next.has(cwdKey)) next.delete(cwdKey); else next.add(cwdKey);
      return next;
    });
  }, []);

  const sectionFoldButtonStyle: React.CSSProperties = {
    display: 'flex', alignItems: 'center', gap: 5, flex: 1,
    background: 'none', border: 'none', cursor: 'pointer',
    color: 'inherit', fontSize: 'inherit', fontWeight: 'inherit',
    letterSpacing: 'inherit', textTransform: 'inherit' as const,
    padding: 0, textAlign: 'left' as const, userSelect: 'none' as const,
  };

  const sectionHeaderStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 28,
    padding: '10px 12px 5px',
    color: tokens.colors.textMuted,
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    userSelect: 'none',
  };

  const iconStyle = (active: boolean): React.CSSProperties => ({
    width: 24,
    height: 24,
    borderRadius: 6,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    background: active ? `${alpha(tokens.colors.accent, 0x26)}` : `${alpha(tokens.colors.border, 0x70)}`,
    color: active ? tokens.colors.accentLight : tokens.colors.textSecondary,
    fontSize: 10,
    fontWeight: 700,
  });

  /**
   * The ▼/▶ every foldable row shows at its right end — headers (SESSIONS, SETTINGS) and group rows
   * (Operators, Chat, Teams, Missions, hosts, Settings groups) — so labels line up and folds look alike.
   * The row itself is the accessible toggle (aria-expanded); this only mirrors it for the pointer.
   */
  const renderFoldButton = (expanded: boolean, onClick: () => void, options: { header?: boolean } = {}) => (
    <button
      type="button"
      onClick={onClick}
      tabIndex={-1}
      aria-hidden="true"
      style={{
        width: 24, height: 24, marginRight: options.header ? -4 : 8, padding: 0, border: 'none', borderRadius: 6,
        background: 'transparent', color: tokens.colors.textMuted, cursor: 'pointer', fontSize: 10, lineHeight: 1, flexShrink: 0,
      }}
    >
      {expanded ? '\u25BC' : '\u25B6'}
    </button>
  );

  /** "+" next to a header or group row (New session, New chat). */
  const addButtonStyle: React.CSSProperties = {
    width: 24, height: 24, padding: 0, border: 'none', borderRadius: 6, background: 'transparent',
    color: tokens.colors.textSecondary, cursor: 'pointer', fontSize: 17, lineHeight: 1, flexShrink: 0,
  };

  const navRowStyle = (active: boolean, nested = false): React.CSSProperties => ({
    width: '100%',
    minHeight: nested ? 32 : 36,
    padding: nested ? '4px 12px 4px 24px' : '6px 12px',
    display: 'flex',
    alignItems: 'center',
    gap: 9,
    border: 'none',
    borderLeft: `3px solid ${active ? tokens.colors.accent : 'transparent'}`,
    background: active ? tokens.colors.surfaceHover : 'transparent',
    color: active ? tokens.colors.textPrimary : tokens.colors.textSecondary,
    fontFamily: 'inherit',
    fontSize: nested ? 12 : 13,
    fontWeight: active ? 600 : 500,
    textAlign: 'left',
    cursor: 'pointer',
  });

  const renderNavItem = (item: NavItem, nested = false) => {
    const active =
      item.active ?? (item.exact ? location.pathname === item.path : isPathActive(item.path));
    return (
      <button
        key={item.key}
        type="button"
        onClick={() => handleNavClick(item.path, item.state)}
        aria-current={active ? 'page' : undefined}
        title={item.title}
        style={navRowStyle(active, nested)}
        onMouseEnter={(event) => {
          if (!active) event.currentTarget.style.background = tokens.colors.surfaceHover;
        }}
        onMouseLeave={(event) => {
          if (!active) event.currentTarget.style.background = 'transparent';
        }}
      >
        <span style={iconStyle(active)} aria-hidden="true"><TileGlyph icon={item.icon} /></span>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {item.label}
        </span>
        {item.tag && (
          <span style={{ flexShrink: 0, padding: '0 6px', border: `1px solid ${tokens.colors.border}`, borderRadius: 999, fontSize: 10, fontWeight: 600, lineHeight: '16px', color: tokens.colors.textMuted }}>
            {item.tag}
          </span>
        )}
        {item.activity && <ActivityDot view={item.activity} size={6} />}
        {!!item.badge && item.badge > 0 && <NavBadge count={item.badge} label={item.badgeLabel} />}
        {item.updateHint && <NavBadge dot variant="update" label={item.updateHint} />}
      </button>
    );
  };

  /**
   * A row with rows under it. **Clicking anywhere on it only folds and unfolds** — the same for Operators,
   * Chat, Teams, Missions, hosts and Settings groups; screens open only from the rows under it (a list screen
   * the row used to open is its first row, e.g. "All chats"). Folded with the current screen inside, its
   * tile is highlighted so the place is still visible.
   */
  const renderGroupRow = (row: {
    icon: string;
    label: string;
    expanded: boolean;
    onToggle: () => void;
    controls: string;
    title?: string;
    labelId?: string;
    containsActive?: boolean;
    nested?: boolean;
    badge?: number;
    badgeLabel?: string;
    /** Shown while folded (e.g. an operator's activity dot). */
    foldedHint?: React.ReactNode;
    /** Buttons between the label and ▼/▶ ("+", wake toggle). */
    actions?: React.ReactNode;
  }) => {
    const hinted = !!row.containsActive && !row.expanded;
    return (
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <button
          type="button"
          onClick={row.onToggle}
          aria-expanded={row.expanded}
          aria-controls={row.controls}
          title={row.title ?? row.label}
          style={{ ...navRowStyle(false, row.nested), width: 'auto', flex: 1, minWidth: 0, ...(row.nested ? { paddingRight: 4 } : {}) }}
          onMouseEnter={(event) => { event.currentTarget.style.background = tokens.colors.surfaceHover; }}
          onMouseLeave={(event) => { event.currentTarget.style.background = 'transparent'; }}
        >
          <span style={iconStyle(hinted)} aria-hidden="true"><TileGlyph icon={row.icon} /></span>
          <span id={row.labelId} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {row.label}
          </span>
          {!row.expanded && row.foldedHint}
          {!!row.badge && row.badge > 0 && <NavBadge count={row.badge} label={row.badgeLabel} />}
        </button>
        {row.actions}
        {renderFoldButton(row.expanded, row.onToggle)}
      </div>
    );
  };

  // WORK — 맨 위 Tickets 한 줄(계정 전체 미읽음 배지), 그다음 Teams /
  // Orchestrations 를 그 순서대로 각자의 목록을 서브메뉴로 펴서 보여준다(티켓 03ca8b5b).
  const ticketsNav = buildTicketsNavItem({
    basePath,
    pathname: location.pathname,
    ticketUnreadTotal: counts.tickets.total,
  });
  const workGroups = buildWorkNavGroups({
    basePath,
    pathname: location.pathname,
    selectedTeamId: searchParams.get('team'),
    teams,
    missions,
    teamsLoading,
    missionsLoading,
  });

  // 앱 안에서 다른 그룹의 영역으로 **이동하면** 접혀 있던 그 그룹을 편다 — 그러지
  // 않으면 현재 위치를 가리키는 서브 항목이 접힌 채 숨는다. 사용자가 직접 접은 다른
  // 그룹은 그대로 둔다.
  //
  // **최초 렌더에서는 펴지 않는다.** 예전에는 마운트에서도 돌아서, 저장된 폴드를
  // 복원해도 "지금 보고 있는 화면이 속한 그룹" 하나는 매번 다시 펼쳐졌다 — 그룹을
  // 접어 둔 채 그 화면에서 새로고침하면 도로 펴졌다. 새로고침은 "이동" 이
  // 아니라 **같은 자리로 돌아오는 것**이므로, 저장된 상태가 이긴다.
  const activeGroupKey = activeWorkGroupKey(workGroups);
  // "이동했는가" 의 기준은 **경로**다. 효과 실행 횟수로 세면 안 된다 — `activeGroupKey`
  // 는 팀·미션 목록이 늦게 도착하면서 mount 이후에 null → 'teams' 로 채워지므로,
  // "첫 실행만 건너뛰기" 는 엉뚱한 실행을 소비하고 정작 값이 생겼을 때 펴 버린다
  // (실측: 그룹을 접어 둔 채 그 화면에서 새로고침하면 도로 펴졌다).
  const mountedPathRef = React.useRef(location.pathname);
  React.useEffect(() => {
    if (!activeGroupKey) return;
    // 같은 자리로 돌아온 것(새로고침·딥링크 전체 로드)은 이동이 아니다 — 저장된
    // 폴드가 이긴다.
    if (location.pathname === mountedPathRef.current) return;
    setCollapsedGroups((prev) => (prev[activeGroupKey] ? { ...prev, [activeGroupKey]: false } : prev));
  }, [activeGroupKey, location.pathname]);

  // Same for Settings groups: moving into a group's screen unfolds it (a reload keeps the saved fold).
  const activeSettingsArea = activeSettingsGroup?.area ?? null;
  React.useEffect(() => {
    if (!activeSettingsArea || location.pathname === mountedPathRef.current) return;
    const key = `settings:${activeSettingsArea}`;
    setCollapsedGroups((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
  }, [activeSettingsArea, location.pathname]);

  const subListTextStyle: React.CSSProperties = {
    padding: '6px 14px 8px 46px',
    fontSize: 11,
    color: tokens.colors.textMuted,
  };

  const renderWorkGroup = (group: WorkNavGroup) => {
    const expanded = !collapsedGroups[group.key];
    const visibleCount = visibleGroupCounts[group.key] ?? SIDEBAR_ROOMS_BASE_COUNT;
    const activeChildId = group.children.find((child) => child.active)?.id ?? null;
    const { visibleItems, hiddenItems } = paginateSidebarItems(group.children, visibleCount, activeChildId);
    const showPager = group.children.length > SIDEBAR_ROOMS_BASE_COUNT;

    const controls = `sidebar-group-${group.key}`;
    // The list screen the row used to open is the first row under it.
    const listPath = group.path;
    const listActive = location.pathname === listPath && !activeChildId;
    return (
      <React.Fragment key={group.key}>
        {renderGroupRow({
          icon: group.icon,
          label: group.label,
          expanded,
          onToggle: () => setCollapsedGroups((prev) => ({ ...prev, [group.key]: expanded })),
          controls,
          containsActive: group.active,
          badge: group.badge,
          badgeLabel: group.badgeLabel,
        })}

        {expanded && (
          <div id={controls}>
          {renderNavItem({
            key: `${group.key}-all`,
            path: listPath,
            icon: '\u2261',
            label: group.key === 'teams' ? translate('All teams') : translate('All missions'),
            active: listActive,
          }, true)}
          <div aria-label={translate('{0} list', { 0: group.label })}>
            {group.loading && group.children.length === 0 ? (
              <div style={subListTextStyle}>{translate('Loading {0}...', { 0: group.label.toLowerCase() })}</div>
            ) : group.children.length === 0 ? (
              <div style={subListTextStyle}>{group.emptyLabel}</div>
            ) : (
              visibleItems.map((child) =>
                renderNavItem(
                  {
                    key: `${group.key}-${child.id}`,
                    path: child.path,
                    // Every nested list (operators, chat rooms, teams, missions) shows the item's own initials;
                    // the full name, cut off when long, is in the title tooltip.
                    icon: nameInitials(child.label),
                    label: child.label,
                    title: child.label,
                    active: child.active,
                    badge: child.badge,
                    badgeLabel: child.badgeLabel,
                    activity: child.activity,
                  },
                  true,
                ),
              )
            )}
            {showPager && (
              <button
                type="button"
                onClick={() =>
                  setVisibleGroupCounts((prev) => ({
                    ...prev,
                    [group.key]: nextVisibleCount(visibleCount, group.children.length, hiddenItems.length > 0),
                  }))
                }
                aria-expanded={hiddenItems.length === 0}
                aria-label={
                  hiddenItems.length > 0
                    ? translate('{0} 더보기, {1}개 더 보기', { 0: group.label, 1: hiddenItems.length })
                    : translate('{0} 목록 접기', { 0: group.label })
                }
                style={navRowStyle(false, true)}
                onMouseEnter={(event) => {
                  event.currentTarget.style.background = tokens.colors.surfaceHover;
                }}
                onMouseLeave={(event) => {
                  event.currentTarget.style.background = 'transparent';
                }}
              >
                <span style={{ flex: 1, minWidth: 0 }}>
                  {hiddenItems.length > 0 ? translate('더보기 ({0})', { 0: hiddenItems.length }) : translate('접기')}
                </span>
              </button>
            )}
          </div>
          </div>
        )}
      </React.Fragment>
    );
  };

  const reportGroup = buildReportNavGroup({ pathname: location.pathname, topics: reportTopicsNav.topics, loading: reportTopicsNav.loading });
  // Moving into a report screen unfolds the group (a reload keeps the saved fold), like Teams/Missions.
  React.useEffect(() => {
    if (!reportGroup.active || location.pathname === mountedPathRef.current) return;
    setCollapsedGroups((prev) => (prev.reports ? { ...prev, reports: false } : prev));
  }, [reportGroup.active, location.pathname]);

  /** Assistant › Reports: "All reports", then my topics, then topics shared with me (marked "Shared"). */
  const renderReportsGroup = () => {
    const group = reportGroup;
    const expanded = !collapsedGroups.reports;
    const controls = 'sidebar-group-reports';
    const activeChildId = group.children.find((child) => child.active)?.id ?? null;
    const { visibleItems, hiddenItems } = paginateSidebarItems(group.children, visibleReportCount, activeChildId);
    return (
      <React.Fragment key="reports">
        {renderGroupRow({
          icon: group.icon,
          label: group.label,
          expanded,
          onToggle: () => setCollapsedGroups((prev) => ({ ...prev, reports: expanded })),
          controls,
          containsActive: group.active,
          actions: (
            <button
              type="button"
              aria-label={translate('New report topic')}
              title={translate('New report topic')}
              onClick={() => handleNavClick(NEW_REPORT_TOPIC_PATH)}
              style={addButtonStyle}
            >
              +
            </button>
          ),
        })}
        {expanded && (
          <div id={controls}>
            {renderNavItem({
              key: 'reports-all',
              path: group.path,
              icon: '\u2261',
              label: translate('All reports'),
              active: location.pathname === group.path,
            }, true)}
            <div aria-label={translate('{0} list', { 0: group.label })}>
              {group.loading && group.children.length === 0 ? (
                <div style={subListTextStyle}>{translate('Loading {0}...', { 0: group.label.toLowerCase() })}</div>
              ) : group.children.length === 0 ? (
                <div style={subListTextStyle}>{group.emptyLabel}</div>
              ) : (
                visibleItems.map((child) => renderNavItem({
                  key: `reports-${child.id}`,
                  path: child.path,
                  icon: nameInitials(child.label),
                  label: child.label,
                  title: child.title,
                  active: child.active,
                  activity: child.activity,
                  tag: child.shared ? translate('Shared') : undefined,
                }, true))
              )}
              {group.children.length > SIDEBAR_ROOMS_BASE_COUNT && (
                <button
                  type="button"
                  onClick={() => setVisibleReportCount((count) => nextVisibleCount(count, group.children.length, hiddenItems.length > 0))}
                  aria-expanded={hiddenItems.length === 0}
                  style={navRowStyle(false, true)}
                >
                  <span style={{ flex: 1, minWidth: 0 }}>
                    {hiddenItems.length > 0 ? translate('더보기 ({0})', { 0: hiddenItems.length }) : translate('접기')}
                  </span>
                </button>
              )}
            </div>
          </div>
        )}
      </React.Fragment>
    );
  };

  // 왼쪽 프레임의 채팅 행이 "지금 이 방에서 에이전트가 일하고 있다"를 말한다.
  const roomActivity = useRoomActivity();

  const activeRoomId = rooms.find((room) => location.pathname === `${basePath}/chat/${room.id}`)?.id ?? null;
  const { displayRooms, hiddenRooms } = paginateSidebarRooms(rooms, visibleRoomCount, activeRoomId);
  // One source of truth once the counts have loaded. Taking the max of the
  // two sources meant a room read on another tab (which clears perRoom via
  // the read event) kept showing the stale number from this tab's up-to-30s
  // -old room snapshot — and a badge you cannot clear by reading is exactly
  // the "wrong number" complaint. Before the first fetch the room snapshot
  // is all we have, so use it then.
  const unreadFor = (room: ChatRoomListItem): number =>
    countsLoaded ? counts.chat.perRoom[room.id] || 0 : room.unread_count || 0;
  const hiddenUnreadTotal = hiddenRooms.reduce((sum, room) => sum + unreadFor(room), 0);
  const showRoomsPager = rooms.length > SIDEBAR_ROOMS_BASE_COUNT;
  const handleToggleRoomsPager = () => {
    setVisibleRoomCount((count) => nextVisibleRoomCount(count, rooms.length, hiddenRooms.length > 0));
  };

  const sidebarClassName = [
    'awb-sidebar',
    overlay ? 'awb-sidebar--overlay' : '',
    overlay && isOpen ? 'awb-sidebar--open' : '',
  ].filter(Boolean).join(' ');

  return (
    <aside
      data-testid="app-sidebar"
      ref={containerRef}
      className={sidebarClassName}
      style={{
        width: overlay ? undefined : 288,
        flexShrink: 0,
        background: tokens.colors.surfaceCard,
        borderRight: `1px solid ${tokens.colors.border}`,
        display: 'flex',
        flexDirection: 'column',
      }}
      role={overlay ? 'dialog' : undefined}
      aria-modal={overlay ? true : undefined}
      aria-label={overlay ? translate('Navigation') : undefined}
    >
      {/* 드로어(모바일)의 머리 — 지금 작업 공간과 닫기. 브랜드 · 알림 · 소리 · 계정은 모든 화면의
          고정 헤더(shell/AppHeader)에 있다. */}
      {overlay && (
        <div
          style={{
            minHeight: 56,
            padding: '6px 6px 6px 12px',
            borderBottom: `1px solid ${tokens.colors.border}`,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span className="awb-ws-glyph" aria-hidden="true">{workspace.icon}</span>
          <strong style={{ flex: 1, minWidth: 0, fontSize: 14, color: tokens.colors.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {workspace.title()}
          </strong>
          <button
            type="button"
            onClick={onClose}
            aria-label={translate('Close navigation')}
            style={{ width: 44, height: 44, border: 'none', borderRadius: 8, background: 'transparent', color: tokens.colors.textSecondary, cursor: 'pointer', fontSize: 18 }}
          >
            ×
          </button>
        </div>
      )}

      <nav
        aria-label={translate('Primary navigation')}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}
      >
        <section aria-labelledby="sidebar-workspace" data-workspace={workspace.id}>
          <div style={sectionHeaderStyle}>
            <span id="sidebar-workspace">{workspace.title()}</span>
            {workspace.id === 'dev' && counts.tickets.total > 0 && (
              <button
                type="button"
                onClick={handleMarkAllTicketsRead}
                disabled={markingAllTicketsRead}
                title={translate('읽지 않은 티켓 코멘트 {0}건을 모두 읽음으로 표시', { 0: counts.tickets.total })}
                style={{
                  border: 'none', background: 'transparent', color: tokens.colors.accentLight,
                  fontSize: 10, fontWeight: 700, textTransform: 'none', letterSpacing: 'normal',
                  cursor: markingAllTicketsRead ? 'default' : 'pointer',
                  opacity: markingAllTicketsRead ? 0.5 : 1, padding: '2px 4px',
                }}
              >
                {translate('{0}건 모두 읽음', { 0: counts.tickets.total })}
              </button>
            )}
          </div>
          {workspace.id === 'business' && hasPermission('business.manage') && company && (
            <div className="business-sidebar-company"><CompanyPicker sidebar onPick={overlay ? onClose : undefined} /></div>
          )}
          {workspaceItems.map((item) => {
            if (item.widget === 'reports') return renderReportsGroup();
            if (item.widget) {
              const group = workGroups.find((g) => g.key === (item.widget === 'missions' ? 'orchestrations' : 'teams'));
              return group ? renderWorkGroup(group) : null;
            }
            if (item.key === 'tickets') return renderNavItem(ticketsNav);
            return renderNavItem({
              key: item.key,
              path: workspace.id === 'business' ? companyPath(item.path, company?.id) : item.path,
              active: item.exact ? location.pathname === item.path : isPathActive(item.path),
              label: item.label(),
              icon: item.icon,
              exact: item.exact,
              ...(item.key === 'marketing'
                ? { badge: marketingPending, badgeLabel: translate('승인 대기 {0}건', { 0: marketingPending }) }
                : {}),
              ...(workspace.id === 'dev' && item.key === 'hosts' ? managerUpdateHint : {}),
            });
          })}
          {workspaceItems.length === 0 && (
            <div style={subListTextStyle}>{translate('This workspace has no screens for your role.')}</div>
          )}
        </section>

        {workspace.id === 'dev' && canUseSessions && <div style={{ height: 1, margin: '6px 12px 0', background: tokens.colors.border }} />}
        {workspace.id === 'dev' && canUseSessions && (
          <section aria-labelledby="sidebar-sessions-heading">
            {/* 섹션 헤더 — 폴드 토글 + 새 세션 버튼 */}
            <div style={sectionHeaderStyle}>
              <button
                type="button"
                aria-expanded={!sessionsCollapsed}
                onClick={() => setSessionsCollapsed((v) => !v)}
                style={sectionFoldButtonStyle}
              >
                <span id="sidebar-sessions-heading">{translate('Sessions')}</span>
              </button>
              <button
                type="button"
                aria-label={translate('New session')}
                title={translate('New session')}
                onClick={() => handleNavClick(`${basePath}/sessions?new=1`)}
                style={addButtonStyle}
              >
                +
              </button>
              {renderFoldButton(!sessionsCollapsed, () => setSessionsCollapsed((v) => !v), { header: true })}
            </div>

            {/* 호스트 > cwd > 세션 트리 */}
            {!sessionsCollapsed && (
              <div aria-label={translate('Runtime Hosts')} style={{ paddingBottom: 4 }}>
                {sessionHostsLoading && sessionHosts.length === 0 ? (
                  <div style={subListTextStyle}>{translate('Loading hosts...')}</div>
                ) : sessionHosts.length === 0 ? (
                  <div style={subListTextStyle}>{translate('No Runtime Host connected')}</div>
                ) : (
                  sessionHosts.map((host) => {
                    const hostExpanded = !collapsedHosts.has(host.manager_id);
                    const hostData = hostSessions[host.manager_id];
                    const hostBasePath = `${basePath}/sessions/${host.manager_id}`;
                    const hostActive = isPathActive(hostBasePath);
                    return (
                      <React.Fragment key={host.manager_id}>
                        {/* 호스트 행 — 누르면 접고 편다. 호스트 화면(작업 폴더별 세션)은 그 아래 첫 줄이다. */}
                        {renderGroupRow({
                          icon: nameInitials(host.name),
                          label: host.name,
                          title: host.hostname && host.hostname !== host.name ? `${host.name} (${host.hostname})` : host.name,
                          expanded: hostExpanded,
                          onToggle: () => toggleHostSessions(host),
                          controls: `sidebar-host-${host.manager_id}`,
                          containsActive: hostActive,
                          nested: true,
                        })}

                        {/* 세션 트리 */}
                        {hostExpanded && (
                          <div id={`sidebar-host-${host.manager_id}`}>
                            {(() => {
                              // Same tree row shape as the working folders under it.
                              const allActive = location.pathname === hostBasePath;
                              return (
                                <button
                                  type="button"
                                  onClick={() => handleNavClick(hostBasePath)}
                                  aria-current={allActive ? 'page' : undefined}
                                  title={translate('{0} — sessions grouped by working directory', { 0: host.hostname || host.name })}
                                  style={{
                                    width: '100%', textAlign: 'left', border: 'none', background: allActive ? tokens.colors.surfaceHover : 'transparent',
                                    display: 'flex', alignItems: 'center', gap: 5, padding: '3px 12px 3px 38px',
                                    color: allActive ? tokens.colors.accent : tokens.colors.textMuted, fontWeight: allActive ? 600 : 500,
                                    cursor: 'pointer', fontSize: 11, fontFamily: 'inherit', minHeight: 24,
                                  }}
                                  onMouseEnter={(e) => { if (!allActive) e.currentTarget.style.background = tokens.colors.surfaceHover; }}
                                  onMouseLeave={(e) => { if (!allActive) e.currentTarget.style.background = 'transparent'; }}
                                >
                                  <span aria-hidden="true" style={{ fontSize: 9, width: 7, textAlign: 'center', flexShrink: 0 }}>{'\u2261'}</span>
                                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{translate('All sessions')}</span>
                                </button>
                              );
                            })()}
                            {hostData?.loading && !hostData.loaded ? (
                              <div style={{ padding: '3px 12px 3px 52px', fontSize: 11, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>
                            ) : !hostData?.groups.length ? (
                              <div style={{ padding: '3px 12px 3px 52px', fontSize: 11, color: tokens.colors.textMuted, fontStyle: 'italic' }}>{translate('No sessions')}</div>
                            ) : (
                              (() => {
                                // 최근 세션이 없는 작업 폴더는 접어 둔다 — 목록 화면이 세션 행에 쓰는 것과 같은 3일 창.
                                const { visible: visibleGroups, hidden: olderGroups } = splitRecentCwdGroups(hostData.groups);
                                const olderHostExpanded = expandedOlderHosts.has(host.manager_id);
                                const shownGroups = olderHostExpanded ? hostData.groups : visibleGroups;
                                return (<>
                              {shownGroups.map((group) => {
                                const cwdKey = `${host.manager_id}:${group.cwd}`;
                                const cwdExpanded = !collapsedHostCwds.has(cwdKey);
                                const hasActive = group.sessions.some(
                                  (s) => location.pathname === sessionPath(``, host.manager_id, s.cli, s.session_id),
                                );
                                return (
                                  <React.Fragment key={cwdKey}>
                                    {/* cwd 헤더 */}
                                    <button
                                      type="button"
                                      onClick={() => toggleCwd(cwdKey)}
                                      title={group.cwd || translate('(unknown directory)')}
                                      style={{
                                        width: '100%', textAlign: 'left', border: 'none', background: 'transparent',
                                        display: 'flex', alignItems: 'center', gap: 5,
                                        padding: '3px 12px 3px 38px',
                                        color: hasActive ? tokens.colors.accent : tokens.colors.textMuted,
                                        cursor: 'pointer', fontSize: 11, fontFamily: 'inherit', minHeight: 24,
                                      }}
                                      onMouseEnter={(e) => { e.currentTarget.style.background = tokens.colors.surfaceHover; }}
                                      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                                    >
                                      <span aria-hidden="true" style={{ fontSize: 7, flexShrink: 0 }}>{cwdExpanded ? '▼' : '▶'}</span>
                                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: MONO }}>
                                        {group.cwdLabel}
                                      </span>
                                      <span style={{ fontSize: 10, color: tokens.colors.textMuted, flexShrink: 0 }}>{group.sessions.length}</span>
                                    </button>
                                    {/* 세션 행 */}
                                    {cwdExpanded && (() => {
                                      const { visible: alwaysVisible, hidden } = splitRecentSessions(group.sessions);
                                      const olderExpanded = expandedOlderCwds.has(cwdKey);
                                      const displayed = olderExpanded ? group.sessions : alwaysVisible;
                                      return (
                                        <>
                                          {displayed.map((s) => {
                                            const sPath = sessionPath(``, host.manager_id, s.cli, s.session_id);
                                            const sActive = location.pathname === sPath;
                                            const displayTitle = operatorForSession(operators, host.manager_id, s.cli, s.session_id)?.name ?? sessionDisplayTitle(s);
                                            // 세션 목록·세션 헤더와 **같은** 어휘. 예전엔 여기에만
                                            // 따로 색 표가 있어 같은 'busy' 세션이 사이드바에선
                                            // 노란 점, 세션 화면에선 파란 pill 로 보였다.
                                            const activity = sessionActivity(s.live_status);
                                            return (
                                              <button
                                                key={s.session_id}
                                                type="button"
                                                onClick={() => handleNavClick(sPath)}
                                                aria-current={sActive ? 'page' : undefined}
                                                title={displayTitle}
                                                style={{
                                                  width: '100%', textAlign: 'left', border: 'none',
                                                  borderLeft: `3px solid ${sActive ? tokens.colors.accent : 'transparent'}`,
                                                  background: sActive ? tokens.colors.surfaceHover : 'transparent',
                                                  display: 'flex', alignItems: 'center', gap: 6,
                                                  padding: '2px 10px 2px 50px',
                                                  color: sActive ? tokens.colors.textPrimary : tokens.colors.textSecondary,
                                                  cursor: 'pointer', fontSize: 11, fontFamily: 'inherit', minHeight: 26,
                                                }}
                                                onMouseEnter={(e) => { if (!sActive) e.currentTarget.style.background = tokens.colors.surfaceHover; }}
                                                onMouseLeave={(e) => { if (!sActive) e.currentTarget.style.background = 'transparent'; }}
                                              >
                                                <span style={{ fontSize: 9, fontWeight: 700, color: sActive ? tokens.colors.accent : tokens.colors.textMuted, whiteSpace: 'nowrap', fontFamily: MONO, flexShrink: 0 }}>
                                                  {runtimeLabel(s.cli).slice(0, 2).toUpperCase()}
                                                </span>
                                                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                  {displayTitle}
                                                </span>
                                                <ActivityDot view={activity} size={6} />
                                              </button>
                                            );
                                          })}
                                          {hidden.length > 0 && (
                                            <button
                                              type="button"
                                              onClick={() => setExpandedOlderCwds((prev) => {
                                                const next = new Set(prev);
                                                if (next.has(cwdKey)) next.delete(cwdKey); else next.add(cwdKey);
                                                return next;
                                              })}
                                              style={{
                                                width: '100%', textAlign: 'left', border: 'none', background: 'transparent',
                                                padding: '2px 10px 2px 50px', color: tokens.colors.textMuted,
                                                cursor: 'pointer', fontSize: 10.5, fontFamily: 'inherit', minHeight: 22,
                                              }}
                                              onMouseEnter={(e) => { e.currentTarget.style.color = tokens.colors.textSecondary; }}
                                              onMouseLeave={(e) => { e.currentTarget.style.color = tokens.colors.textMuted; }}
                                            >
                                              {olderExpanded ? translate('접기 ↑') : translate('+{0}개 더 보기', { 0: hidden.length })}
                                            </button>
                                          )}
                                        </>
                                      );
                                    })()}
                                  </React.Fragment>
                                );
                              })}
                              {olderGroups.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setExpandedOlderHosts((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(host.manager_id)) next.delete(host.manager_id);
                                    else next.add(host.manager_id);
                                    return next;
                                  })}
                                  style={{
                                    width: '100%', textAlign: 'left', border: 'none', background: 'transparent',
                                    padding: '2px 10px 2px 38px', color: tokens.colors.textMuted,
                                    cursor: 'pointer', fontSize: 10.5, fontFamily: 'inherit', minHeight: 22,
                                  }}
                                  onMouseEnter={(e) => { e.currentTarget.style.color = tokens.colors.textSecondary; }}
                                  onMouseLeave={(e) => { e.currentTarget.style.color = tokens.colors.textMuted; }}
                                >
                                  {olderHostExpanded ? translate('접기 ↑') : translate('+{0}개 폴더 더 보기', { 0: olderGroups.length })}
                                </button>
                              )}
                                </>);
                              })()
                            )}
                          </div>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </div>
            )}
          </section>
        )}

        <div style={{ height: 1, margin: '6px 12px 0', background: tokens.colors.border }} />

        {/* 공통 — 어느 작업 공간에서나 같다: operator 깨우기 · 음성 · 채팅 · 문서. */}
        <div style={sectionHeaderStyle}><span id="sidebar-common">{translate('Common')}</span></div>
        {/* OPERATORS — HOSTS 와 같은 높이의 메뉴 줄이고, 등록된 operator 들이 그 아래 한 단계 들여 나온다
            (WORK 의 Teams/Orchestrations 목록과 같은 모양). 섹션 머리(SESSIONS · CHAT …)로 두면 그 아래 오는
            HOSTS 줄까지 operator 묶음처럼 보인다. 줄을 누르면 목록을 펴고 접는다 — operator 를 모아 보는
            화면은 따로 없다(관리는 Admin → Voice). */}
        {operators.length > 0 && accountId && (() => {
          const expanded = !collapsedGroups.operators;
          const awakeOperator = wake.mode === 'awake' ? operators.find((op) => op.id === wake.operatorId) ?? null : null;
          const awakeActivity: ActivityView = { label: translate('깨어 있음'), tone: 'live', live: true };
          const rows = operators.map(op => {
            const groups = sessionListHosts.has(op.manager_id) ? hostSessions[op.manager_id]?.groups : undefined;
            return { op, activity: sessionActivity(operatorSessionStatus(groups, op)) };
          });
          const active = rows.find(row => row.activity.tone === 'attention')
            ?? rows.find(row => row.activity.tone === 'live') ?? rows.find(row => row.activity.live);
          const foldedActivity = active
            ? { ...active.activity, label: `${active.op.name} · ${active.activity.label}` }
            : awakeOperator && { ...awakeActivity, label: translate('{0} 깨어 있음', { 0: awakeOperator.name }) };
          const toggle = () => setCollapsedGroups((prev) => ({ ...prev, operators: expanded }));
          return (
            <>
              {renderGroupRow({
                icon: '🎙',
                label: translate('Operators'),
                title: awakeOperator ? translate('Operators — {0} 깨어 있음', { 0: awakeOperator.name }) : translate('Operators — 이름을 불러 깨우는 세션들'),
                expanded,
                onToggle: toggle,
                controls: 'sidebar-operators-list',
                containsActive: rows.some(({ op }) => location.pathname === sessionPath(``, op.manager_id, op.cli, op.session_id)),
                foldedHint: foldedActivity ? <ActivityDot view={foldedActivity} size={6} /> : null,
                actions: <WakeToggle operators={operators} />,
              })}
              {expanded && (
                <div id="sidebar-operators-list" aria-label={translate('Operators list')}>
                  {rows.map(({ op, activity }) => {
                    const awake = awakeOperator?.id === op.id;
                    return renderNavItem({
                      key: `operator-${op.id}`,
                      path: sessionPath(``, op.manager_id, op.cli, op.session_id),
                      // Operators are common to every workspace: open the session in the current frame.
                      state: KEEP_FRAME,
                      label: op.name,
                      icon: nameInitials(op.name),
                      title: `${op.name} — ${op.title || runtimeLabel(op.cli)}${op.session_checker ? ` · ${translate('세션 점검 전담')}` : ''}${op.project_checker ? ` · ${translate('Project checker')}` : ''}${awake ? translate(' (깨어 있음)') : ''}`,
                      activity: awake && (activity.tone === 'idle' || (activity.tone === 'queued' && !activity.live)) ? awakeActivity : activity,
                    }, true);
                  })}
                </div>
              )}
            </>
          );
        })()}
        {(hasPermission('voice.use') || hasPermission('voice.call')) && renderNavItem({
          key: 'voice-assistant', path: '/voice', label: translate('Voice assistant'), icon: '☎',
        })}
        {renderNavItem({ key: 'memo', path: '/memo', label: translate('Memo'), icon: '📝' })}

        {/* Chat — a group row like Operators above it (and Teams/Missions): the row folds the rooms, "+" starts
            a chat, and "All chats" is the first row under it. */}
        <section aria-labelledby="sidebar-chat-heading">
          {renderGroupRow({
            icon: '💬',
            label: translate('Chat'),
            labelId: 'sidebar-chat-heading',
            expanded: !chatsCollapsed,
            onToggle: () => setChatsCollapsed((v) => !v),
            controls: 'sidebar-chat-list',
            containsActive: location.pathname === `${basePath}/chat` || location.pathname.startsWith(`${basePath}/chat/`),
            badge: counts.chat.total,
            badgeLabel: translate('읽지 않은 채팅 메시지 {0}건', { 0: counts.chat.total }),
            actions: (
              <button
                type="button"
                aria-label={translate('New chat')}
                title={translate('New chat')}
                onClick={() => handleNavClick(`${basePath}/chat?new=1`)}
                style={addButtonStyle}
              >
                +
              </button>
            ),
          })}

          {!chatsCollapsed && renderNavItem({
            key: 'chat-all',
            path: `${basePath}/chat`,
            icon: '\u2261',
            label: translate('All chats'),
            exact: true,
          }, true)}
          {!chatsCollapsed && <div
            id="sidebar-chat-list"
            aria-label={translate('Chat rooms')}
            style={{
              minHeight: roomsLoading ? 40 : undefined,
              paddingBottom: 4,
            }}
          >
            {roomsLoading && rooms.length === 0 ? (
              <div style={subListTextStyle}>{translate('Loading chats...')}</div>
            ) : rooms.length === 0 ? (
              <div style={subListTextStyle}>{translate('No chats yet')}</div>
            ) : (
              displayRooms.map((room) => {
                const roomPath = `${basePath}/chat/${room.id}`;
                const active = location.pathname === roomPath;
                const unread = unreadFor(room);
                return (
                  <button
                    key={room.id}
                    type="button"
                    onClick={() => handleNavClick(roomPath)}
                    aria-current={active ? 'page' : undefined}
                    title={roomDisplayName(room)}
                    style={navRowStyle(active, true)}
                    onMouseEnter={(event) => {
                      if (!active) event.currentTarget.style.background = tokens.colors.surfaceHover;
                    }}
                    onMouseLeave={(event) => {
                      if (!active) event.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <span aria-hidden="true" style={iconStyle(active)}>
                      {nameInitials(roomDisplayName(room))}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {roomDisplayName(room)}
                    </span>
                    <ActivityDot view={roomActivity.view(room.id)} size={6} />
                    {unread > 0 && (
                      <NavBadge
                        count={unread}
                        label={translate('{0} 읽지 않은 메시지 {1}건', { 0: roomDisplayName(room), 1: unread })}
                      />
                    )}
                  </button>
                );
              })
            )}
            {showRoomsPager && (
              <button
                type="button"
                onClick={handleToggleRoomsPager}
                aria-expanded={hiddenRooms.length === 0}
                aria-label={
                  hiddenRooms.length > 0
                    ? translate('더보기, {0}개 더 보기', { 0: hiddenRooms.length })
                    : translate('채팅 목록 접기')
                }
                style={navRowStyle(false, true)}
                onMouseEnter={(event) => {
                  event.currentTarget.style.background = tokens.colors.surfaceHover;
                }}
                onMouseLeave={(event) => {
                  event.currentTarget.style.background = 'transparent';
                }}
              >
                <span style={{ flex: 1, minWidth: 0 }}>
                  {hiddenRooms.length > 0 ? translate('더보기 ({0})', { 0: hiddenRooms.length }) : translate('접기')}
                </span>
                {hiddenRooms.length > 0 && hiddenUnreadTotal > 0 && (
                  <NavBadge
                    count={hiddenUnreadTotal}
                    label={translate('숨겨진 채팅의 읽지 않은 메시지 {0}건', { 0: hiddenUnreadTotal })}
                  />
                )}
              </button>
            )}
          </div>}
        </section>

        <div style={{ height: 1, margin: '6px 12px 0', background: tokens.colors.border }} />

        <section aria-labelledby="sidebar-docs">
          <div style={sectionHeaderStyle}><span id="sidebar-docs">{translate('Docs')}</span></div>
          {renderNavItem({ key: 'library', path: `${basePath}/library`, label: translate('Library'), icon: 'L' })}
          {renderNavItem({ key: 'resources', path: `${basePath}/resources`, label: translate('Resources'), icon: 'R' })}
        </section>

        <div style={{ height: 1, margin: '6px 12px 0', background: tokens.colors.border }} />

        <section aria-labelledby="sidebar-settings" style={{ paddingBottom: 8 }}>
          <div style={sectionHeaderStyle}>
            <button
              type="button"
              aria-expanded={!(sectionCollapsed['settings'] ?? false)}
              onClick={() => toggleSection('settings')}
              style={sectionFoldButtonStyle}
            >
              <span id="sidebar-settings">{translate('Settings')}</span>
            </button>
            {renderFoldButton(!(sectionCollapsed['settings'] ?? false), () => toggleSection('settings'), { header: true })}
          </div>
          {!(sectionCollapsed['settings'] ?? false) && (
            <>
              {renderNavItem({ key: 'settings-overview', path: `${basePath}/settings`, label: translate('Settings Overview'), icon: '⚙', exact: true })}
              {settingsGroups.map((group) => {
                // Folded unless the current screen is inside it, until the user folds or unfolds it.
                const foldKey = `settings:${group.area}`;
                const inside = activeSettingsGroup?.area === group.area;
                const open = collapsedGroups[foldKey] === undefined ? inside : !collapsedGroups[foldKey];
                const groupBadge = group.items.reduce((sum, item) => sum + (settingsBadge(item.badge).badge ?? 0), 0);
                return (
                  <React.Fragment key={group.area}>
                    {renderGroupRow({
                      icon: group.icon,
                      label: group.title(),
                      expanded: open,
                      onToggle: () => setCollapsedGroups((prev) => ({ ...prev, [foldKey]: open })),
                      controls: `sidebar-settings-${group.area}`,
                      containsActive: inside,
                      ...(groupBadge > 0 && !open ? { badge: groupBadge, badgeLabel: translate('{0}: {1} to check', { 0: group.title(), 1: groupBadge }) } : {}),
                    })}
                    {open && (
                      <div id={`sidebar-settings-${group.area}`}>
                        {group.items.map((item) => renderNavItem({
                          key: item.key,
                          path: item.path,
                          label: item.title(),
                          icon: item.icon,
                          ...settingsBadge(item.badge),
                        }, true))}
                      </div>
                    )}
                  </React.Fragment>
                );
              })}
            </>
          )}
        </section>
      </nav>

      {/* 언어 — 모든 작업 공간에서 같은 자리(예전과 같다). 화면 테마는 계정 메뉴에 있다. */}
      <div style={{ padding: '8px 12px', borderTop: `1px solid ${tokens.colors.border}` }}>
        <LanguageSelect />
      </div>
    </aside>
  );
}
