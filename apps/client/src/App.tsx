import { t as translate } from './i18n/core';
import { useLocale } from './i18n/react';
import React, { useEffect, useRef, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { canonicalWorkPath } from './utils/workRoutes';
import { ToastProvider, useToast } from './contexts/ToastContext';
import { LoadingProvider } from './contexts/LoadingContext';
import { ConfirmProvider } from './contexts/ConfirmContext';
import LoginPage from './components/LoginPage';
import AppLayout from './components/AppLayout';
import { ChunkLoadErrorBoundary } from './components/common';
import { tokens } from './tokens';
import ServerConfigField from './components/ServerConfigField';
import { WorkspaceHomeRedirect } from './modes/WorkspaceContext';

// 라우트 단위 코드 스플리팅: 무거운 페이지 컴포넌트를 지연 로드해 초기 번들을
// 작게 유지한다 (티켓 33a8ccc4 — 1.18MB 단일 청크 경고 해소).
// Tickets — 접근 가능한 계정을 합친 티켓 풀(보드 없음, docs/tickets.md). Kanban/List 두 뷰.
const TicketsPage = lazy(() => import('./components/tickets/TicketsPage'));
// Projects — 저장소 + Host 별 메인 클론 폴더(repository Resource 를 대체).
const ProjectsPage = lazy(() => import('./components/projects/ProjectsPage'));
const AutoRunsPage = lazy(() => import('./auto-runs/AutoRunsPage'));
const LibraryPage = lazy(() => import('./components/LibraryPage'));const AdminPage = lazy(() => import('./components/admin/AdminPage'));
const ChatPage = lazy(() => import('./components/ChatPage'));
const UsersPage = lazy(() => import('./components/UsersPage'));
const AccountChannelsPage = lazy(() => import('./components/AccountChannelsPage'));
const AccountApiKeysPage = lazy(() => import('./components/AccountApiKeysPage'));
const McpConnectionsPage = lazy(() => import('./components/McpConnectionsPage'));
const SessionMcpPage = lazy(() => import('./components/SessionMcpPage'));
const AccountManagementPage = lazy(() => import('./components/AccountManagementPage'));
const AccountSettingsPage = lazy(() => import('./components/AccountSettingsPage'));
const SettingsOverviewPage = lazy(() => import('./components/SettingsOverviewPage'));
const PersonalPasswordManager = lazy(() => import('./components/PersonalPasswordManager'));
// Workspace homes (docs/app-modes.md). The Assistant is the default home on a first visit.
const AssistantHome = lazy(() => import('./components/assistant/AssistantHome'));
const ReportsHome = lazy(() => import('./reports/ReportsHome'));
const ReportTopicNew = lazy(() => import('./reports/ReportTopicNew'));
const ReportTopicPage = lazy(() => import('./reports/ReportTopicPage'));
const DevHome = lazy(() => import('./components/workspace/DevHome'));
const BusinessHome = lazy(() => import('./components/workspace/BusinessHome'));
const AutomationHome = lazy(() => import('./components/workspace/AutomationHome'));
const NotFoundPage = lazy(() => import('./components/workspace/NotFoundPage'));
const VoiceAssistantPage = lazy(() => import('./voice/VoiceAssistantPage'));
const MemoPage = lazy(() => import('./components/memo/MemoPage'));
const ContactsPage = lazy(() => import('./components/contacts/ContactsPage'));
// Agent Session(CLI 직접 세션) — Chat 과 나란한 별개 표면이자 기본 랜딩.
const SessionsPage = lazy(() => import('./components/sessions/SessionsPage'));
const WebPreviewPage = lazy(() => import('./components/sessions/WebPreviewPage'));
const HostsPage = lazy(() => import('./components/HostsPage'));
const TerminalsPage = lazy(() => import('./components/terminals/TerminalsPage'));
// CLI Memory — Runtime Host 의 LLM CLI 메모리 파일(docs/cli-memory.md).
const MemoryPage = lazy(() => import('./components/memory/MemoryPage'));
// Skills — Knowledge 아래 범위별 배정(docs/skills.md).
const SkillsKnowledgePage = lazy(() => import('./components/knowledge/SkillsKnowledgePage'));
// 오케스트레이션 모드 — 칸반 보드와 같은 최상위 작업 표면.
const OrchestrationPage = lazy(() => import('./components/orchestration/OrchestrationPage'));
const OrchestrationTeamsPage = lazy(() => import('./components/orchestration/OrchestrationTeamsPage'));
const MissionDetailPage = lazy(() => import('./components/orchestration/MissionDetailPage'));
// Ontology Graph UI 셸(ticket d22b83b4) — 캔버스 없는 라우트/사이드바/배지.
const OntologyGraphPage = lazy(() => import('./components/ontology/OntologyGraphPage'));
// Marketing — 에이전트가 돌리는 제품 마케팅 캠페인과 사람의 승인함(docs/marketing.md).
const MarketingPage = lazy(() => import('./components/marketing/MarketingPage'));
const BusinessLayout = lazy(() => import('./components/business/BusinessLayout'));
const BusinessMailPage = lazy(() => import('./components/business/BusinessMailPage'));
const BusinessPage = lazy(() => import('./components/business/BusinessPage'));
const MarketingCampaignPage = lazy(() => import('./components/marketing/MarketingCampaignPage'));
const MarketingContactsPage = lazy(() => import('./components/marketing/MarketingContactsPage'));
// Inventory — 계정 소유 물품 · 위치 · 프로젝트 예약 · 재고 원장(docs/inventory.md). /inventory/* 를 스스로 라우팅한다.
const InventoryApp = lazy(() => import('./inventory/InventoryApp'));
// Health — 이미 쓰는 건강 · 운동 앱의 기록을 모아 보여 준다(docs/wellness.md). /wellness/* 를 스스로 라우팅한다.
const WellnessApp = lazy(() => import('./wellness/WellnessApp'));
// Play analytics — 게임의 플레이 기록을 보여 준다(docs/play-analytics.md). /play/* 를 스스로 라우팅한다.
const PlayAnalyticsApp = lazy(() => import('./play/PlayAnalyticsApp'));

// 지연 로드되는 라우트 청크를 가져오는 동안 보여줄 폴백.
function RouteFallback() {
  useLocale();
  return (
    <div style={{
      minHeight: '60vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      color: tokens.colors.textMuted,
      fontSize: '13px',
    }}>
      Loading...
    </div>
  );
}

// Old links keep their query and fragment while work uses stable routes.
export function GlobalRedirect({ to }: { to: string }) {
  useLocale();
  const { search, hash } = useLocation();
  return <Navigate to={`/${to}${search}${hash}`} replace />;
}

/** `/` — the remembered workspace's home, or the Assistant on a first visit. Deep links are untouched. */
export function DefaultRedirect() {
  useLocale();
  return <WorkspaceHomeRedirect />;
}

export function LegacyPathRedirect() {
  useLocale();
  const { pathname, search, hash } = useLocation();
  return <Navigate to={`${canonicalWorkPath(pathname)}${search}${hash}`} replace />;
}

export function LegacyBoardsRedirect() {
  useLocale();
  return <GlobalRedirect to="tickets" />;
}

export function LegacyOrchestrationTeamsRedirect() {
  useLocale();
  return <GlobalRedirect to="teams" />;
}

function AppContent() {
  useLocale();
  const { isAuthenticated, isLoading, serverUnavailable } = useAuth();
  const { showToast } = useToast();
  const wasAuthenticated = useRef(false);

  // Show toast when auth state transitions from authenticated → not authenticated
  useEffect(() => {
    if (isLoading) return;
    if (wasAuthenticated.current && !isAuthenticated) {
      showToast(translate('Session expired. Please log in again.'), 'error');
    }
    wasAuthenticated.current = isAuthenticated;
  }, [isAuthenticated, isLoading, showToast]);

  if (isLoading) {
    return (
      <div style={{
        minHeight: '100vh',
        background: tokens.colors.surface,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}>
        <div style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 16,
        }}>
          <div style={{
            width: 48, height: 48, borderRadius: 12,
            background: tokens.gradients.accent,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '24px', fontWeight: 700, color: 'white',
          }}>W</div>
          <div style={{ color: tokens.colors.textMuted, fontSize: '13px' }}>Loading...</div>
        </div>
      </div>
    );
  }

  if (serverUnavailable) {
    return (
      <div style={{
        minHeight: '100vh',
        background: tokens.colors.surface,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}>
        <div style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 16,
          maxWidth: 400,
          textAlign: 'center',
        }}>
          <div style={{
            width: 48, height: 48, borderRadius: 12,
            background: tokens.colors.border,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '24px', fontWeight: 700, color: tokens.colors.textMuted,
          }}>W</div>
          <div style={{ fontSize: '16px', fontWeight: 700, color: tokens.colors.textPrimary }}>
            {translate('Server Unavailable')}</div>
          <div style={{ fontSize: '13px', color: tokens.colors.textSecondary, lineHeight: 1.5 }}>
            {translate('Unable to connect to the AWB server. Make sure the server is running and try again.')}</div>
          <button
            onClick={() => window.location.reload()}
            style={{
              marginTop: 8,
              padding: '8px 20px',
              background: tokens.colors.accent,
              color: 'white',
              border: 'none',
              borderRadius: 6,
              fontSize: '13px',
              fontWeight: 600,
              cursor: 'pointer',
              fontFamily: 'inherit',
            }}
          >
            {translate('Retry')}</button>
          {/* 막다른 해소: 서버에 못 닿아 로그인 화면조차 안 뜰 때 여기서 주소를 바꾼다
              (Android 앱에서는 앱의 연결 화면을 연다). */}
          <div style={{
            width: '100%', marginTop: 8, paddingTop: 16,
            borderTop: `1px solid ${tokens.colors.border}`, textAlign: 'left',
          }}>
            <ServerConfigField />
          </div>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <LoginPage />;
  }

  return (
    <ChunkLoadErrorBoundary>
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route element={<AppLayout />}>
            <Route index element={<DefaultRedirect />} />
            <Route path="ws/:wsId/*" element={<LegacyPathRedirect />} />
            <Route path="agents/*" element={<GlobalRedirect to="sessions" />} />
            <Route path="dashboard" element={<GlobalRedirect to="sessions" />} />
            {/* Assistant (비서) */}
            <Route path="assistant" element={<AssistantHome />} />
            {/* Reports (docs/reports.md) — topics a person set up, their reports, settings and sharing */}
            <Route path="assistant/reports" element={<ReportsHome />} />
            <Route path="assistant/reports/new" element={<ReportTopicNew />} />
            <Route path="assistant/reports/:topicId" element={<ReportTopicPage />} />
            {/* Common in every workspace */}
            <Route path="voice" element={<VoiceAssistantPage />} />
            {/* Memos (docs/memos.md) — `memo/new` starts one */}
            <Route path="memo" element={<MemoPage />} />
            <Route path="memo/:memoId" element={<MemoPage />} />
            {/* Contacts (docs/contacts.md) — `contacts/new` adds somebody */}
            <Route path="contacts" element={<ContactsPage />} />
            <Route path="contacts/:contactId" element={<ContactsPage />} />
            {/* Dev (개발) */}
            <Route path="dev" element={<DevHome />} />
            <Route path="dev/hosts" element={<HostsPage />} />
            <Route path="sessions" element={<SessionsPage />} />
            <Route path="sessions/:managerId" element={<SessionsPage />} />
            <Route path="sessions/:managerId/:cli/:sessionId" element={<SessionsPage />} />
            <Route path="sessions/:managerId/:cli/:sessionId/web-preview" element={<WebPreviewPage />} />
            <Route path="terminals" element={<TerminalsPage />} />
            <Route path="terminals/:managerId" element={<TerminalsPage />} />
            <Route path="terminals/:managerId/:terminalId" element={<TerminalsPage />} />
            <Route path="tickets" element={<TicketsPage />} />
            <Route path="boards/*" element={<LegacyBoardsRedirect />} />
            <Route path="board/settings" element={<LegacyBoardsRedirect />} />
            <Route path="projects" element={<ProjectsPage />} />
            <Route path="auto-runs" element={<AutoRunsPage />} />
            <Route path="qa" element={<AccountManagementPage kind="qa" />} />
            <Route path="security" element={<AccountManagementPage kind="security" />} />
            <Route path="ontology-graph" element={<OntologyGraphPage />} />
            {/* Play analytics (docs/play-analytics.md) */}
            <Route path="play/*" element={<PlayAnalyticsApp />} />
            {/* Business (회사 운영) */}
            <Route element={<BusinessLayout />}>
              <Route path="business/home" element={<BusinessHome />} />
              <Route path="business" element={<BusinessPage view="overview" />} />
              <Route path="business/operations" element={<BusinessPage view="operations" />} />
              <Route path="business/cashbook" element={<BusinessPage view="cashbook" />} />
              <Route path="business/trademarks" element={<BusinessPage view="trademarks" />} />
              <Route path="business/mail" element={<BusinessMailPage />} />
              <Route path="business/connectors" element={<BusinessPage view="connectors" />} />
              <Route path="marketing" element={<MarketingPage />} />
              <Route path="marketing/contacts" element={<MarketingContactsPage />} />
              <Route path="marketing/:campaignId" element={<MarketingCampaignPage />} />
            </Route>
            {/* Inventory workspace routes — added by feat/inventory-mvp (docs/app-modes.md "물품 관리 연결") */}
            <Route path="inventory/*" element={<InventoryApp />} />
            {/* Health workspace (docs/wellness.md) */}
            <Route path="wellness/*" element={<WellnessApp />} />
            {/* Automation & AI (자동화·AI) */}
            <Route path="automation" element={<AutomationHome />} />
            <Route path="actions" element={<AccountManagementPage kind="actions" />} />
            <Route path="functions" element={<AccountManagementPage kind="functions" />} />
            <Route path="schedules" element={<AccountManagementPage kind="schedules" />} />
            <Route path="teams" element={<OrchestrationTeamsPage />} />
            <Route path="missions" element={<OrchestrationPage />} />
            <Route path="missions/:missionId" element={<MissionDetailPage />} />
            <Route path="orchestration/*" element={<LegacyPathRedirect />} />
            <Route path="skills" element={<SkillsKnowledgePage />} />
            <Route path="memory" element={<MemoryPage />} />
            <Route path="memory/:managerId" element={<MemoryPage />} />
            {/* Common: chat and docs */}
            <Route path="chat" element={<ChatPage />} />
            <Route path="chat/:roomId" element={<ChatPage />} />
            <Route path="library" element={<LibraryPage />} />
            <Route path="resources" element={<AccountManagementPage kind="resources" />} />
            {/* Settings (common in every workspace). Security, Connections and Admin system are hubs
                over the existing screens; each screen keeps its route, owner and permission check. */}
            <Route path="settings" element={<SettingsOverviewPage />} />
            <Route path="settings/security" element={<SettingsOverviewPage area="security" />} />
            <Route path="settings/connections" element={<SettingsOverviewPage area="connections" />} />
            <Route path="settings/admin" element={<SettingsOverviewPage area="admin" />} />
            <Route path="settings/defaults" element={<AccountSettingsPage />} />
            <Route path="settings/users" element={<UsersPage />} />
            <Route path="settings/credentials" element={<AccountManagementPage kind="credentials" />} />
            <Route path="settings/password-manager" element={<PersonalPasswordManager />} />
            <Route path="settings/agent-site-access" element={<Navigate to="/settings/password-manager" replace />} />
            <Route path="settings/channels" element={<AccountChannelsPage />} />
            <Route path="settings/api-keys" element={<AccountApiKeysPage />} />
            <Route path="settings/mcp" element={<McpConnectionsPage />} />
            <Route path="settings/mcp-servers" element={<SessionMcpPage />} />
            <Route path="settings/claude-profiles" element={<AccountManagementPage kind="claude-backend-profiles" />} />
            <Route path="settings/members" element={<GlobalRedirect to="settings/users" />} />
            <Route path="settings/ownership" element={<GlobalRedirect to="settings/defaults" />} />
            <Route path="settings/workspace" element={<GlobalRedirect to="settings/defaults" />} />
            <Route path="hosts" element={<HostsPage />} />
            <Route path="users" element={<GlobalRedirect to="settings/users" />} />
            <Route path="channels" element={<GlobalRedirect to="settings/channels" />} />
            <Route path="api-keys" element={<GlobalRedirect to="settings/api-keys" />} />
            <Route path="credentials" element={<GlobalRedirect to="settings/credentials" />} />
            <Route path="catalog" element={<GlobalRedirect to="functions" />} />
            <Route path="claude-backend-profiles" element={<GlobalRedirect to="settings/claude-profiles" />} />
            <Route path="admin/*" element={<AdminPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </Suspense>
    </ChunkLoadErrorBoundary>
  );
}

export default function App() {
  useLocale();
  return (
    <ToastProvider>
      <AuthProvider>
        <LoadingProvider>
          <ConfirmProvider>
            <AppContent />
          </ConfirmProvider>
        </LoadingProvider>
      </AuthProvider>
    </ToastProvider>
  );
}
