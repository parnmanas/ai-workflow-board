import { useLocale } from '../i18n/react';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Outlet } from 'react-router-dom';
import Sidebar from './Sidebar';
import { CompanyProvider } from './business/CompanyContext';
import PullToRefresh from './PullToRefresh';
import { useDialogFocus } from './useDialogFocus';
import { ArtifactPanelProvider } from '../contexts/ArtifactPanelContext';
import ArtifactPanel, { ArtifactToggleButton } from './ArtifactPanel';
import TicketArtifactController from './TicketArtifactController';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { api } from '../api';
import { BoardStreamProvider } from '../contexts/BoardStreamContext';
import { NotificationProvider } from '../contexts/NotificationContext';
import { TicketMetaProvider } from '../contexts/TicketMetaContext';
import VoiceAnnouncer from '../voice/VoiceAnnouncer';
import { SessionProposalNotifier } from './sessions/SessionProposalCards';
import WakeListener from '../voice/WakeListener';
import AndroidAppBridge from '../native/AndroidAppBridge';
import { useAuth } from '../contexts/AuthContext';
import AppHeader from './shell/AppHeader';
import { WorkspaceProvider } from '../modes/WorkspaceContext';
import type { ChatRoomListItem } from '../types';

/**
 * Persistent authenticated-user shell — Phase 1 FOUND-03 / FOUND-04 / D-10.
 *
 * Renders the Sidebar and a React Router <Outlet /> for the nested child route.
 * Tickets, Sessions, Chat, Settings, and Admin are all nested under this layout.
 *
 * SSE Reconnect Contract (D-10 architectural intent):
 * This component owns the single authoritative real-time stream subscription
 * via <BoardStreamProvider>, which wraps the <Outlet />. Because AppLayout
 * remains mounted across nested-route changes, the underlying EventSource
 * stays alive while navigating Tickets → Stub → Tickets. No downstream component
 * may instantiate its own EventSource — subscribers pull events through
 * useBoardStream() / useBoardStreamEvent() instead.
 *
 * See .planning/phases/01-foundation/01-UI-SPEC.md §"SSE Reconnect Contract".
 */
export default function AppLayout() {
  useLocale();
  const isMobile = useMediaQuery('(max-width: 767px)');
  // Desktop keeps the Hermes-style navigation visible. Only narrow mobile
  // viewports use the off-canvas drawer.
  const drawerMode = isMobile;
  const artifactOverlay = useMediaQuery('(max-width: 1100px)');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);

  // Mobile keyboards can resize only the visual viewport. Keep the composer
  // inside that visible area; pinch zoom remains under the user's control.
  useEffect(() => {
    const viewport = window.visualViewport;
    const shell = shellRef.current;
    if (!viewport || !shell) return;
    const syncHeight = () => {
      if (viewport.scale === 1) shell.style.setProperty('--awb-viewport-height', `${viewport.height}px`);
    };
    syncHeight();
    viewport.addEventListener('resize', syncHeight);
    return () => {
      viewport.removeEventListener('resize', syncHeight);
      shell.style.removeProperty('--awb-viewport-height');
    };
  }, []);
  const { currentAccountId, user } = useAuth();
  const [sidebarRooms, setSidebarRooms] = useState<ChatRoomListItem[]>([]);
  const [sidebarRoomsLoading, setSidebarRoomsLoading] = useState(false);

  const roomsAccountRef = useRef<string | null>(null);
  roomsAccountRef.current = currentAccountId ?? null;

  const fetchSidebarRooms = useCallback(async (accountId: string) => {
    setSidebarRoomsLoading(true);
    try {
      const rooms = await api.listChatRooms(undefined, accountId);
      // 계정을 바꾼 뒤 늦게 온 이전 계정의 응답은 버린다.
      if (roomsAccountRef.current !== accountId) return;
      setSidebarRooms(rooms);
    } catch {
      // 실패를 "방 없음" 으로 바꾸지 않는다 — 서버 재시작 중에는 마지막으로 받은 목록을 두고, 30초 폴링이 다시 묻는다.
    } finally {
      setSidebarRoomsLoading(false);
    }
  }, []);

  useEffect(() => {
    // 다른 계정의 방을 남겨 두지 않는다 — 첫 요청이 실패해도 이전 계정의 목록이 보이면 안 된다.
    setSidebarRooms([]);
    if (!currentAccountId) {
      setSidebarRoomsLoading(false);
      return;
    }
    fetchSidebarRooms(currentAccountId);

    // The Sidebar intentionally does not own an EventSource. A low-frequency
    // fallback keeps room metadata fresh while other pages are open, and
    // ChatPage pushes immediate snapshots through chat-rooms-changed.
    const timer = window.setInterval(() => fetchSidebarRooms(currentAccountId), 30_000);
    const handleRoomChange = (event: Event) => {
      const detail = (event as CustomEvent<{
        accountId?: string;
        rooms?: ChatRoomListItem[];
      }>).detail;
      if (Array.isArray(detail.rooms)) {
        setSidebarRooms(detail.rooms);
        setSidebarRoomsLoading(false);
      } else {
        fetchSidebarRooms(currentAccountId);
      }
    };
    window.addEventListener('chat-rooms-changed', handleRoomChange);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('chat-rooms-changed', handleRoomChange);
    };
  }, [currentAccountId, fetchSidebarRooms]);

  // 모바일 드로어 모드를 벗어나 데스크톱으로 확대되면 열린 드로어를 닫는다.
  useEffect(() => {
    if (!drawerMode) setDrawerOpen(false);
  }, [drawerMode]);

  // Escape 로 드로어 닫기
  useEffect(() => {
    if (!drawerMode || !drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerMode, drawerOpen]);

  // 드로어(off-canvas 네비)의 초기 포커스·Tab 트랩·opener(햄버거) 복귀를 Modal/Artifact
  // 패널과 동일한 공용 훅으로 통일한다(F2-5). 열리면 사이드바 내 첫 포커스 요소로 이동,
  // Tab 은 사이드바 안에 갇히고, 닫히면 열었던 햄버거 버튼으로 포커스가 되돌아온다.
  const drawerRef = useRef<HTMLElement>(null);
  useDialogFocus({ active: drawerMode && drawerOpen, trap: true, containerRef: drawerRef });

  return (
    // BoardStreamProvider wraps the whole authenticated shell (Sidebar + main)
    // because Sidebar now subscribes to `user_mention` SSE events for the unread
    // badge. The provider itself is a singleton — moving it up does NOT add an
    // extra EventSource connection. ArtifactPanelProvider(에픽 bf65ca00 S1)는 셸
    // 하나만 마운트해 채팅 카드(S2/S3)가 우측 패널을 구동하게 한다.
    <WorkspaceProvider>
    <CompanyProvider key={`${user?.id}:${currentAccountId}`}>
    <BoardStreamProvider>
    <NotificationProvider>
    {/* 음성 알림 · 음성 지원 — 화면을 그리지 않고 모든 화면에서 산다(docs/voice-operator.md). */}
    <VoiceAnnouncer />
    <WakeListener />
    <AndroidAppBridge />
    {/* operator 의 작업 제안 — 새 제안을 알리고 목록을 따라간다(docs/voice-operator.md "작업 제안"). */}
    <SessionProposalNotifier />
    <ArtifactPanelProvider>
    <TicketMetaProvider>
    <TicketArtifactController>
    <div ref={shellRef} className="awb-shell" data-testid="app-shell">
      {/* Fixed header in every workspace: workspace switcher and label, command/search,
          Assistant · Chat · Voice, mentions, notifications, Settings · Security, account. */}
      <AppHeader drawerMode={drawerMode} drawerOpen={drawerOpen} onOpenDrawer={() => setDrawerOpen(true)} />
      <div className="awb-body">
        <Sidebar
          overlay={drawerMode}
          isOpen={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          accountId={currentAccountId}
          rooms={sidebarRooms}
          roomsLoading={sidebarRoomsLoading}
          containerRef={drawerRef}
        />
        {drawerMode && drawerOpen && (
          <div
            className="awb-sidebar-backdrop"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
        )}
        {/* The frame is keyed by the signed-in user and account: a different sign-in
            remounts every page so nothing from the previous account stays on screen. */}
        <div className="awb-main" key={`${user?.id ?? 'anon'}:${currentAccountId ?? 'none'}`}>
          <PullToRefresh disabled={drawerMode && drawerOpen}>
            <Outlet />
          </PullToRefresh>
        </div>
        {/* 우측 Artifact 패널 — 데스크톱은 본문 옆 영역, 모바일은 오버레이 시트.
            닫혀 있으면 null 을 반환해 레이아웃에 영향 없음. */}
        <ArtifactPanel isMobile={artifactOverlay} />
      </div>
    </div>
    </TicketArtifactController>
    </TicketMetaProvider>
    </ArtifactPanelProvider>
    </NotificationProvider>
    </BoardStreamProvider>
    </CompanyProvider>
    </WorkspaceProvider>
  );
}
