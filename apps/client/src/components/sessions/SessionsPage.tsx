import { t as translate, getLocale } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../api';
import { useBoardStream, useBoardStreamEvent } from '../../contexts/BoardStreamContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { AGENT_SESSIONS_CHANGED_EVENT, useAgentSessionsNav } from '../../hooks/useAgentSessionsNav';
import { useConversationScroll } from '../../hooks/useConversationScroll';
import { tokens, alpha } from '../../tokens';
import type {
  AgentSessionConfigOption,
  AgentSessionEventEvent,
  AgentSessionEventRecord,
  AgentSessionHost,
  AgentSessionLiveSnapshot,
  AgentSessionRestartSettings,
  AgentSessionSummary,
  AgentSessionUpdateEvent,
  VoiceOperator,
} from '../../types';
import { ActivityPill, Button, EmptyState, ErrorState } from '../common';
import PageHeader from '../PageHeader';
import CliSettingsPanel from './CliSettingsPanel';
import NewSessionModal from './NewSessionModal';
import RuntimeOptionControl from '../runtime/RuntimeOptionControl';
import { SessionPin } from './SessionCleanupPanel';
import SessionHeaderMenu, { SessionMenuItem, SessionMenuSection } from './SessionHeaderMenu';
import SessionProcessSettings from './SessionProcessSettings';
import SessionProposalCards from './SessionProposalCards';
import { proposalsForSession, useSessionProposals } from './sessionProposals';
import SessionComposer from './SessionComposer';
import { sessionDraftKey } from './sessionDraft';
import type { SessionPrompt, VoiceWakeBinding } from './SessionComposer';
import type { LocalModelLoader } from './SessionModel';
import SessionTranscript from './SessionTranscript';
import SessionLastInput from './SessionLastInput';
import SessionUsageLimits from './SessionUsageLimits';
import { useSessionUsageRefresh } from './useSessionUsageRefresh';
import { groupSessionsByCwd, SessionListUpdates, sessionPath, splitRecentSessions, type CwdGroup, type NewSessionSource } from './sessionList.logic';
import { KEEP_FRAME, keepsFrame } from '../../modes/registry';
import { acpSessionClis, useCliCatalog } from '../../cli/catalog';
import { useReadRepliesSetting, useSpeechState, useVoiceConfig } from '../../voice/useVoice';
import { speechPlayer, type TextSpeechStream } from '../../voice/speechPlayer';
import { TurnAnswerTracker, shouldSpeakFinishedTurn, SEGMENT_BREAKS } from '../../voice/turnAnswer.logic';
import { sessionTargetKey, setViewingSession } from '../../voice/announcements';
import { reportViewingSession } from '../../voice/presence';
import { operatorForSession, operatorRegistrationNotice, useVoiceOperators } from '../../voice/operator';
import OperatorDialog from '../../voice/OperatorDialog';
import { playEarcon } from '../../voice/earcon';
import { isFillerUtterance, matchWake, splitSleepMarker, withWakeNote } from '../../voice/wake.logic';
import { useWakeState, wakeStore } from '../../voice/wakeState';
import { useAuth } from '../../contexts/AuthContext';
import {
  appendLiveEvent,
  buildTranscript,
  canConnect,
  canPrompt,
  describeSessionAuth,
  describeSessionStatus,
  headerControlLabel,
  isWaitingStatus,
  lastUserInput,
  mergeLiveSnapshot,
  pendingInteraction,
  runtimeLabel,
  sessionDisplayTitle,
  shouldAutoConnect,
  splitHeaderConfigOptions,
} from './sessionTranscript.logic';

/**
 * Sessions — Agent Session(CLI 직접 세션) 표면.
 *   /sessions                        Runtime Host 목록
 *   /sessions/:managerId             그 장비의 모든 세션 (cwd 별 그룹)
 *   /sessions/:managerId/:cli/:id    트랜스크립트(장비의 기록) + 라이브 스트림 + 컴포저
 *
 * Chat(ChatPage) 과는 데이터도 계약도 다르다: 방/참여자/멘션이 없고, 기록은 장비의 CLI 홈에서
 * 오며, 권한 요청은 여기서 사용자가 결정한다.
 */

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/**
 * 세션 상태 pill — 색·라벨·애니메이션은 공용 진행 어휘(src/activity.ts)에서 온다.
 * `data-session-status` 는 이 표면의 테스트 훅이라 유지한다.
 */
function StatusPill({ status }: { status: string | null | undefined }) {
  useLocale();
  return (
    <ActivityPill
      view={describeSessionStatus(status)}
      dataAttr={{ 'data-session-status': status || 'idle' }}
    />
  );
}

function CliBadge({ cli }: { cli: string }) {
  useLocale();
  return (
    <span
      style={{
        fontSize: 10.5, fontWeight: 600, color: tokens.colors.accentSubtle, background: tokens.colors.badgeAgentBg,
        border: `1px solid ${alpha(tokens.colors.accent, 0x55)}`, borderRadius: 999, padding: '1px 8px', whiteSpace: 'nowrap',
      }}
    >
      {runtimeLabel(cli)}
    </span>
  );
}

/** 세션 메뉴의 정보 한 줄(이름 · 값). 긴 폴더 경로나 세션 id 도 잘리지 않고 줄바꿈된다. */
function MenuFact({ term, mono, tone, title, children, ...rest }: {
  term: string; mono?: boolean; tone?: 'muted' | 'danger'; title?: string; children: React.ReactNode; 'data-session-auth'?: string;
}) {
  useLocale();
  return (
    <>
      <dt style={{ color: tokens.colors.textMuted }}>{term}</dt>
      <dd
        {...rest}
        title={title}
        style={{ color: tone === 'danger' ? tokens.colors.dangerLight : tokens.colors.textPrimary, fontFamily: mono ? MONO : undefined }}
      >
        {children}
      </dd>
    </>
  );
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const min = Math.round((Date.now() - t) / 60_000);
  if (min < 1) return translate('just now');
  if (min < 60) return translate('{0}m ago', { 0: min });
  const h = Math.round(min / 60);
  if (h < 24) return translate('{0}h ago', { 0: h });
  return translate('{0}d ago', { 0: Math.round(h / 24) });
}

// ─── Runtime Host 목록 ──────────────────────────────────────────────────────

function HostsIndex({ accountId, hosts, loading, error, onReload, onNew }: {
  accountId: string; hosts: AgentSessionHost[]; loading: boolean; error: string | null; onReload: () => void; onNew: () => void;
}) {
  useLocale();
  const navigate = useNavigate();
  const catalog = useCliCatalog();
  const sessionCliNames = acpSessionClis(catalog).map((d) => d.label).join(', ');
  return (
    <>
      <PageHeader
        title={translate('Sessions')}
        description={translate('Drive a CLI on one of your Runtime Hosts — {0} — including the sessions already on that machine.', { 0: sessionCliNames })}
        actions={<Button variant="primary" size="sm" onClick={onNew} disabled={hosts.length === 0}>{translate('New session')}</Button>}
      />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 20 }}>
        {error ? (
          <ErrorState message={error} onRetry={onReload} />
        ) : loading && hosts.length === 0 ? (
          <div style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('Loading Runtime Hosts…')}</div>
        ) : hosts.length === 0 ? (
          <EmptyState
            title={translate('No Runtime Host is connected')}
            description={translate('Sessions run on a machine with awb-agent-manager. Pair one from the AI Agents page, and install claude-agent-acp or codex-acp there.')}
          />
        ) : (
          <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))' }}>
            {hosts.map((host) => (
              <div
                key={host.manager_id}
                style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.lg, background: tokens.colors.surfaceCard, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <span style={{ fontSize: 14, fontWeight: 600, color: tokens.colors.textPrimary }}>{host.name}</span>
                  <span style={{ fontSize: 11, color: tokens.colors.textMuted, fontFamily: MONO }}>{host.hostname}</span>
                  <span style={{ marginLeft: 'auto', fontSize: 10.5, color: tokens.colors.textMuted }}>{translate('seen')} {relativeTime(host.last_seen_at)}</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  {host.clis.length === 0
                    ? <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{translate('No ACP-capable CLI reported')}</span>
                    : host.clis.map((cli) => {
                        const bound = host.cli_settings?.[cli] ?? null;
                        return (
                          <span
                            key={cli}
                            title={bound ? translate('Signs in with "{0}"', { 0: bound.name }) : translate('Uses the host\'s own login')}
                            style={{
                              border: `1px solid ${alpha(tokens.colors.accent, 0x55)}`, background: tokens.colors.badgeAgentBg, color: tokens.colors.accentSubtle,
                              borderRadius: 999, padding: '3px 10px', fontSize: 11.5, fontWeight: 600,
                            }}
                          >
                            {bound ? '🔑 ' : ''}{runtimeLabel(cli)}
                          </span>
                        );
                      })
                  }
                </div>
                <div style={{ marginTop: 4 }}>
                  <button
                    type="button"
                    onClick={() => navigate(`/sessions/${host.manager_id}`)}
                    style={{
                      border: `1px solid ${alpha(tokens.colors.accent, 0x66)}`, background: 'transparent', color: tokens.colors.accentSubtle,
                      borderRadius: tokens.radii.md, padding: '5px 14px', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
                    }}
                  >
                    {translate('Open sessions →')}</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// ─── 호스트 세션 목록 — cwd 기준 그룹 ─────────────────────────────────────

function CwdGroupCard({ group, accountId, managerId, operators, onNew }: {
  group: CwdGroup; accountId: string; managerId: string; operators: readonly VoiceOperator[]; onNew: (cwd: string) => void;
}) {
  useLocale();
  const navigate = useNavigate();
  const [showOlder, setShowOlder] = useState(false);
  const latestTime = group.sessions[0]?.updated_at;

  // 사이드바와 같은 창을 쓴다(splitRecentSessions) — 두 곳이 어긋나면 같은 폴더가 서로 다르게 보인다.
  const { visible: alwaysVisible, hidden: hiddenSessions } = splitRecentSessions(group.sessions);
  const displayed = showOlder ? group.sessions : alwaysVisible;

  return (
    <div style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.lg, background: tokens.colors.surfaceCard, overflow: 'hidden' }}>
      {/* 그룹 헤더 */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px',
        borderBottom: `1px solid ${tokens.colors.border}`, background: `${alpha(tokens.colors.surface, 0x88)}`,
      }}>
        <span
          style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, color: tokens.colors.textPrimary, fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={group.cwd}
        >
          {group.cwd || translate('(unknown directory)')}
        </span>
        <span style={{ fontSize: 11, color: tokens.colors.textMuted, whiteSpace: 'nowrap' }}>{relativeTime(latestTime)}</span>
        <button
          type="button"
          onClick={() => onNew(group.cwd)}
          style={{
            border: `1px solid ${alpha(tokens.colors.accent, 0x66)}`, background: 'transparent', color: tokens.colors.accentSubtle,
            borderRadius: tokens.radii.md, padding: '2px 10px', fontSize: 11, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap',
          }}
        >
          {translate('+ New')}</button>
      </div>
      {/* 세션 행 */}
      {displayed.map((s, i) => (
        <button
          key={s.session_id}
          type="button"
          onClick={() => navigate(sessionPath(``, managerId, s.cli, s.session_id))}
          style={{
            width: '100%', textAlign: 'left', border: 'none',
            borderTop: i === 0 ? 'none' : `1px solid ${tokens.colors.border}`,
            background: 'transparent', padding: '9px 14px', color: tokens.colors.textPrimary,
            cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10, fontFamily: 'inherit',
          }}
        >
          <CliBadge cli={s.cli} />
          <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {operatorForSession(operators, managerId, s.cli, s.session_id)?.name ?? sessionDisplayTitle(s)}
          </span>
          {s.source === 'awb' && (
            <span style={{ fontSize: 10, color: tokens.colors.textMuted, border: `1px solid ${tokens.colors.border}`, borderRadius: 999, padding: '0 6px', whiteSpace: 'nowrap' }}>AWB</span>
          )}
          {s.live_status && s.live_status !== 'idle' && <StatusPill status={s.live_status} />}
          <span style={{ fontSize: 11, color: tokens.colors.textMuted, whiteSpace: 'nowrap', minWidth: 48, textAlign: 'right' }}>{relativeTime(s.updated_at)}</span>
        </button>
      ))}
      {/* 오래된 세션 토글 */}
      {hiddenSessions.length > 0 && (
        <button
          type="button"
          onClick={() => setShowOlder((v) => !v)}
          style={{
            width: '100%', textAlign: 'center', border: 'none',
            borderTop: `1px solid ${tokens.colors.border}`,
            background: `${alpha(tokens.colors.surface, 0x55)}`, padding: '6px 14px',
            color: tokens.colors.textMuted, cursor: 'pointer', fontSize: 11.5, fontFamily: 'inherit',
          }}
        >
          {showOlder ? translate('접기 ↑') : translate('{0}개 더 보기 ↓', { 0: hiddenSessions.length })}
        </button>
      )}
    </div>
  );
}

function HostProjectsView({ accountId, managerId, host, onNew, onNewWithCwd }: {
  accountId: string; managerId: string; host: AgentSessionHost | null; onNew: () => void; onNewWithCwd: (cwd: string) => void;
}) {
  useLocale();
  const navigate = useNavigate();
  const { hasPermission } = useAuth();
  const operators = useVoiceOperators(hasPermission('voice.use'));
  const [sessionsByCli, setSessionsByCli] = useState<Record<string, AgentSessionSummary[]>>({});
  const listUpdatesRef = useRef(new SessionListUpdates());
  const loadSequenceRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<string[]>([]);
  const [showSettings, setShowSettings] = useState<string | null>(null); // cli 이름
  const cliKey = JSON.stringify(host?.clis ?? []);
  const instanceId = host?.instance_id;

  const load = useCallback(async () => {
    if (!instanceId) return;
    const clis = JSON.parse(cliKey) as string[];
    const sequence = ++loadSequenceRef.current;
    const checkpoint = listUpdatesRef.current.checkpoint();
    setLoading(true);
    setSessionsByCli((prev) => Object.fromEntries(clis.map((cli) => [cli, prev[cli] ?? []])));
    const errs: string[] = [];
    setErrors([]);
    await Promise.all(clis.map(async (cli) => {
      try {
        const list = await api.listHostSessions(managerId, cli);
        if (loadSequenceRef.current !== sequence) return;
        const merged = listUpdatesRef.current.merge(managerId, cli, Array.isArray(list) ? list : [], checkpoint);
        setSessionsByCli((prev) => ({ ...prev, [cli]: merged }));
      } catch (err: any) {
        errs.push(`${runtimeLabel(cli)}: ${err?.message || translate('fetch failed')}`);
      }
    }));
    if (loadSequenceRef.current !== sequence) return;
    setErrors(errs);
    setLoading(false);
  }, [cliKey, instanceId, managerId]);

  useEffect(() => { void load(); return () => { loadSequenceRef.current++; }; }, [load]);

  useBoardStreamEvent('agent_session_update', useCallback((data: AgentSessionUpdateEvent) => {
    const s = data?.session;
    if (!s || s.manager_id !== managerId || !listUpdatesRef.current.record(s)) return;
    const checkpoint = listUpdatesRef.current.checkpoint() - 1;
    setSessionsByCli((prev) => ({
      ...prev, [s.cli]: listUpdatesRef.current.merge(managerId, s.cli, prev[s.cli] ?? [], checkpoint),
    }));
  }, [managerId]));

  // 매니저 재시작/소멸(인스턴스 등록·제거) 뒤에는 모든 프로세스가 죽었으므로 목록을 다시 묻는다.
  useBoardStreamEvent('agent_instance_update', useCallback((data: any) => {
    const action = data?.action;
    if ((action !== 'registered' && action !== 'removed') || data?.instance?.agent_id !== managerId) return;
    void load();
  }, [managerId, load]));

  const groups = useMemo(() => groupSessionsByCwd(sessionsByCli), [sessionsByCli, getLocale()]);
  const hostName = host?.name || managerId.slice(0, 8);
  const totalSessions = groups.reduce((n, g) => n + g.sessions.length, 0);

  return (
    <>
      <PageHeader
        title={hostName}
        description={host ? translate('{0} — sessions grouped by working directory', { 0: host.hostname }) : translate('This Runtime Host is not connected right now.')}
        actions={<Button variant="primary" size="sm" onClick={onNew}>{translate('New session')}</Button>}
        moreActions={close => (
          <>
            <Button variant="ghost" size="sm" onClick={() => { close(); navigate('/sessions'); }}>{translate('All hosts')}</Button>
            <Button variant="ghost" size="sm" onClick={() => { close(); void load(); }} disabled={loading}>{translate('Reload')}</Button>
            {host && host.clis.map((cli) => {
              const bound = host.cli_settings?.[cli] ?? null;
              return (
                <Button
                  key={cli}
                  variant={showSettings === cli ? 'secondary' : 'ghost'}
                  size="sm"
                  onClick={() => { close(); setShowSettings((v) => (v === cli ? null : cli)); }}
                  title={bound ? translate('Signs in with "{0}"', { 0: bound.name }) : translate('Uses the host\'s own login')}
                >
                  {bound ? `🔑 ${runtimeLabel(cli)}` : runtimeLabel(cli)}
                </Button>
              );
            })}
          </>
        )}
      />
      {showSettings && (
        <div style={{ paddingTop: 12 }}>
          <CliSettingsPanel accountId={accountId} managerId={managerId} cli={showSettings} hostName={hostName} onChanged={() => window.dispatchEvent(new Event(AGENT_SESSIONS_CHANGED_EVENT))} />
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 20 }}>
        {errors.length > 0 && (
          <div style={{ marginBottom: 12, padding: '8px 12px', background: `${alpha(tokens.colors.warningBg, 0x55)}`, border: `1px solid ${alpha(tokens.colors.warningLight, 0x44)}`, borderRadius: tokens.radii.md, fontSize: 12, color: tokens.colors.warningLight }}>
            {errors.join(' · ')}
          </div>
        )}
        {loading && totalSessions === 0 ? (
          <div style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('Asking the Runtime Host for sessions…')}</div>
        ) : groups.length === 0 ? (
          <EmptyState
            title={translate('No sessions on this host yet')}
            description={translate('{0} has no saved sessions. Start one and it will show up here — and in the CLI\'s own history.', { 0: hostName })}
            action={<Button variant="primary" onClick={onNew}>{translate('Start a session')}</Button>}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 960 }}>
            {groups.map((group) => (
              <CwdGroupCard key={group.cwd} group={group} accountId={accountId} managerId={managerId} operators={operators} onNew={onNewWithCwd} />
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// ─── 세션 뷰 ────────────────────────────────────────────────────────────────

/**
 * 세션 하나의 화면(헤더 · 전사 · 작성란). 높이가 정해진 세로 flex 부모 안에 둔다 — Sessions 페이지와
 * Business 업무 상세(업무가 이어 쓰는 세션)가 같은 것을 쓴다. 세션 화면을 표면마다 따로 만들지 말 것.
 */
export function SessionView({ accountId, managerId, cli, sessionId, host, onNew }: {
  accountId: string; managerId: string; cli: string; sessionId: string; host: AgentSessionHost | null;
  /** New session from this screen — same Host, CLI, folder and settings as this session. */
  onNew: (source: NewSessionSource) => void;
}) {
  useLocale();
  const navigate = useNavigate();
  // An operator session opened inside another workspace stays there when it moves to a new conversation.
  const keepFrame = keepsFrame(useLocation().state);
  const { showToast } = useToast();
  const confirm = useConfirm();
  const webPreviewPath = `/sessions/${encodeURIComponent(managerId)}/${encodeURIComponent(cli)}/${encodeURIComponent(sessionId)}/web-preview`;
  const workspace = useMemo(() => ({ accountId, managerId, cli, sessionId }), [accountId, managerId, cli, sessionId]);
  const [summary, setSummary] = useState<AgentSessionSummary | null>(null);
  const [live, setLiveRaw] = useState<AgentSessionLiveSnapshot | null>(null);
  // **과거가 현재를 덮지 못하게** 모든 갱신을 한 규칙으로 모은다. 상태는 지연이 서로 다른
  // 세 경로(SSE 즉시 · 하트비트 30초 · RPC 최대 120초)로 들어오는데, 예전에는 7곳에서
  // 무조건 덮어써서 느린 RPC 응답이 최신 SSE 패치를 되돌렸다 — 그게 "대화는 끝났는데
  // working", "돌고 있는데 ready" 의 원인이다. 판정 근거(`updated_at`)는 스냅샷에 이미
  // 실려 있었고 비교하는 쪽만 없었다. 규칙은 mergeLiveSnapshot 에 있다.
  const setLive = useCallback((next: AgentSessionLiveSnapshot | null) => {
    setLiveRaw((prev) => mergeLiveSnapshot(prev, next));
  }, []);
  const [events, setEvents] = useState<AgentSessionEventRecord[]>([]);
  const [restarting, setRestarting] = useState(false);
  const restartPendingRef = useRef(false);
  const [nextHistoryBefore, setNextHistoryBefore] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const olderPendingRef = useRef(false);
  const historyGenerationRef = useRef(0);
  const viewActiveRef = useRef(false);
  const historyLiveRef = useRef<AgentSessionEventRecord[] | null>(null);
  const refreshedUsage = useSessionUsageRefresh(accountId, managerId, cli, sessionId);
  const usageEvents = useMemo(() => [...events, ...refreshedUsage], [events, refreshedUsage]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [decidingRequestId, setDecidingRequestId] = useState<string | null>(null);

  // ── 음성 (docs/voice-operator.md) ── 턴이 끝나면 답을 소리로 읽는다. 엔진은 서버 설정이고,
  // 읽을지 말지는 이 단말의 선택이다. 핸들러는 ref 로 최신 값을 본다(구독을 다시 걸지 않게).
  const voiceConfig = useVoiceConfig();
  const ttsReady = !!voiceConfig?.tts.ready;
  const [readReplies, setReadReplies] = useReadRepliesSetting();
  const speech = useSpeechState();
  const speakPrefsRef = useRef({ readReplies, ttsReady, pcm: !!voiceConfig?.tts.streaming });
  speakPrefsRef.current = { readReplies, ttsReady, pcm: !!voiceConfig?.tts.streaming };
  // 말로 물으면 답도 소리로 — "읽기" 를 켜 두지 않았어도 마지막 프롬프트가 음성이었으면 읽는다.
  const lastPromptSpokenRef = useRef(false);
  // 라이브 스트림만 따라간다 — 화면의 이벤트 배열은 창 상한으로 앞이 잘려 긴 턴의 답을 잃을 수 있다.
  const answerTrackerRef = useRef<TurnAnswerTracker | null>(null);
  if (!answerTrackerRef.current) answerTrackerRef.current = new TurnAnswerTracker();
  const liveSpeechRef = useRef(new Map<string, TextSpeechStream>());
  const speechKeyPrefix = `${managerId}/${cli}/${sessionId}:`;
  const speakingHere = speech.speaking && !!speech.key?.startsWith(speechKeyPrefix);
  // Operator — 이 세션에 이름을 붙여 사이트 관리 에이전트로 등록한다(admin). 사이드바 OPERATORS 가
  // 여기를 열고, "헤이 <이름>" 으로 부르면 여기서 깨어난다(docs/voice-operator.md "음성 지원 · 잠들기").
  const { hasPermission } = useAuth();
  const canManageOperators = !!voiceConfig && hasPermission('admin.access');
  const operators = useVoiceOperators(hasPermission('voice.use'));
  const thisOperator = operatorForSession(operators, managerId, cli, sessionId);
  // operator 의 작업 제안 — 이 세션에 시키자는 것과, 이 세션이 operator 면 그 operator 가 낸 것.
  const allProposals = useSessionProposals();
  const proposals = useMemo(
    () => proposalsForSession(allProposals, { manager_id: managerId, cli, session_id: sessionId }, thisOperator?.id ?? null),
    [allProposals, managerId, cli, sessionId, thisOperator?.id, getLocale()],
  );
  const [operatorDialogOpen, setOperatorDialogOpen] = useState(false);
  const wake = useWakeState();
  useEffect(() => {
    if (!wake.enabled && speechPlayer.state.key?.startsWith(speechKeyPrefix)) speechPlayer.stop();
  }, [wake.enabled, speechKeyPrefix]);
  const awakeHere = !!thisOperator && wake.mode === 'awake' && wake.operatorId === thisOperator.id;
  const wakeRefs = useRef({ awake: awakeHere, operator: thisOperator, operators });
  wakeRefs.current = { awake: awakeHere, operator: thisOperator, operators };
  // 이 operator 의 화면이 열려 있는 동안 등록한다 — 떠나면 잠든다.
  const thisOperatorId = thisOperator?.id ?? null;
  useEffect(() => (thisOperatorId ? wakeStore.attach(thisOperatorId) : undefined), [thisOperatorId]);
  // Android 백그라운드 wake 딥링크(?say=…) — 콜드스타트에서도 부른 말 뒤의 첫 요청을
  // 보낸다. wakeStore가 기억해 컴포저가 깨어나자마자 전송한다. URL에서는 지워 새로고침
  // 때 다시 보내지 않게 한다.
  const [detailParams, setDetailParams] = useSearchParams();
  const sayConsumedRef = useRef(false);
  useEffect(() => {
    if (sayConsumedRef.current || !thisOperatorId) return;
    const say = detailParams.get('say');
    if (!say) return;
    sayConsumedRef.current = true;
    wakeStore.wake(thisOperatorId, say, 'notification');
    const next = new URLSearchParams(detailParams);
    next.delete('say');
    setDetailParams(next, { replace: true });
  }, [thisOperatorId, detailParams, setDetailParams]);
  // 다른 화면으로 가면 이 세션의 낭독을 멈춘다 — 무엇을 읽는지 보이지 않는 소리는 소음이다.
  useEffect(() => () => {
    if (speechPlayer.state.key?.startsWith(speechKeyPrefix)) speechPlayer.stop();
    liveSpeechRef.current.clear();
  }, [speechKeyPrefix]);
  // 이 세션을 보고 있는 동안에는 이 세션에 대한 음성 알림을 말하지 않는다(답은 여기서 읽는다).
  useEffect(() => {
    setViewingSession(sessionTargetKey(managerId, cli, sessionId));
    return () => setViewingSession(null);
  }, [managerId, cli, sessionId]);
  // 서버에도 알린다 — 보고 있는 세션의 완료·대기는 operator 에게 보고하지 않는다(docs/voice-operator.md "작업 보고").
  // 깨어 있는 대화를 맡은 동안은 탭이 숨어도 이 화면이 답을 읽으므로 보고 있는 것으로 알린다.
  const voiceAvailable = !!voiceConfig;
  useEffect(() => {
    if (!voiceAvailable) return;
    reportViewingSession({ manager_id: managerId, cli, session_id: sessionId }, awakeHere);
  }, [voiceAvailable, managerId, cli, sessionId, awakeHere]);
  useEffect(() => () => reportViewingSession(null), [managerId, cli, sessionId]);
  // 이 화면이 보낸 턴 — 여기서 읽는 것은 이것뿐이다. 다른 데서 시작된 턴(AWB 가 operator 에게 보낸 작업 보고
  // 등)의 답은 음성 알림이 들려준다 — 두 경로가 같은 답을 두 번 읽지 않게.
  const ownTurnIdsRef = useRef(new Set<string>());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** 첨부 이미지가 나중에 디코딩되며 높이를 키울 때 바닥을 유지하기 위한 내용 래퍼. */
  const contentRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    const generation = ++historyGenerationRef.current;
    historyLiveRef.current = [];
    olderPendingRef.current = false;
    setLoadingOlder(false);
    setOlderError(null);
    setNextHistoryBefore(null);
    setLoading(true);
    try {
      const detail = await api.getHostSession(managerId, cli, sessionId);
      if (generation !== historyGenerationRef.current) return;
      setSummary(detail.session);
      setLive(detail.live);
      let loaded = Array.isArray(detail.events) ? detail.events : [];
      for (const event of historyLiveRef.current ?? []) loaded = appendLiveEvent(loaded, event);
      setEvents(loaded);
      setNextHistoryBefore(detail.next_before ?? null);
      setError(null);
    } catch (err: any) {
      if (generation === historyGenerationRef.current) setError(err?.message || translate('Failed to load the session from the Runtime Host'));
    } finally {
      if (generation === historyGenerationRef.current) {
        historyLiveRef.current = null;
        setLoading(false);
      }
    }
  }, [managerId, cli, sessionId]);

  useEffect(() => {
    viewActiveRef.current = true;
    void load();
    return () => { viewActiveRef.current = false; historyGenerationRef.current++; };
  }, [load]);

  const matches = useCallback((d: { manager_id?: string; cli?: string; session_id?: string } | null | undefined) =>
    !!d && d.manager_id === managerId && d.cli === cli && d.session_id === sessionId, [managerId, cli, sessionId]);

  useBoardStreamEvent('agent_session_update', useCallback((data: AgentSessionUpdateEvent) => {
    if (!matches(data?.session)) return;
    setLive(data.session);
  }, [matches]));

  useBoardStreamEvent('agent_session_event', useCallback((data: AgentSessionEventEvent) => {
    if (!matches(data) || !data.event) return;
    if (historyLiveRef.current) historyLiveRef.current = appendLiveEvent(historyLiveRef.current, data.event);
    setEvents((prev) => appendLiveEvent(prev, data.event));
    // 보고 있는 화면에서만 읽는다. 다른 화면에 있을 때 알리는 것은 음성 알림의 몫이다.
    // 이름을 불러 깨운 대화는 탭이 숨어 있어도 읽는다 — 켜 둔 단말을 스피커처럼 쓰는 경우다.
    const finished = answerTrackerRef.current?.push(data.event);
    const turnId = data.event.turn_id;
    if (!turnId || !ownTurnIdsRef.current.has(turnId)) return;
    const { awake, operator: op } = wakeRefs.current;
    const prefs = speakPrefsRef.current;
    const canRead = wakeStore.state.enabled && prefs.ttsReady
      && (awake || ((prefs.readReplies || lastPromptSpokenRef.current) && document.visibilityState === 'visible'));
    let stream = liveSpeechRef.current.get(turnId);
    if (canRead && data.event.type === 'text') {
      if (!stream) {
        stream = speechPlayer.beginStream(`${speechKeyPrefix}${turnId}`, { summary: !!op, pcm: prefs.pcm });
        liveSpeechRef.current.set(turnId, stream);
      }
      stream.update(answerTrackerRef.current?.currentText(turnId) ?? '');
    } else if (!canRead) stream?.cancel();
    if (SEGMENT_BREAKS.has(data.event.type)) stream?.endSegment();
    if (!finished || !ownTurnIdsRef.current.has(finished.turnId)) return;
    ownTurnIdsRef.current.delete(finished.turnId);
    liveSpeechRef.current.delete(finished.turnId);
    // operator 가 대화를 마무리하면 답 끝에 잠들기 표시를 붙인다 — 다 읽은 뒤에 잠든다.
    const { text: answer, sleep } = splitSleepMarker(finished.answer);
    const wakeActivation = wakeStore.state.wokeAt;
    const goToSleep = () => {
      if (!sleep || !awake || !op || wakeStore.state.wokeAt !== wakeActivation) return;
      playEarcon('sleep');
      wakeStore.sleep(op.id);
    };
    // 음성 지원이 꺼져 있으면 읽지 않는다 — "답을 소리로 읽기" 설정이나 말로 한
    // 요청(voice in → voice out)과 무관하게 이 단말에서는 낭독하지 않는다.
    const speak = wakeStore.state.enabled && prefs.ttsReady && shouldSpeakFinishedTurn({ ...finished, answer })
      && (awake || ((prefs.readReplies || lastPromptSpokenRef.current) && document.visibilityState === 'visible'));
    // operator 의 답은 첫 문단(귀로 들을 요약)만 읽는다 — 작업 결과를 통째로 옮긴 답은 길고 장황하다.
    if (stream) {
      if (!speak) stream.cancel();
      void stream.finish().then(goToSleep);
    } else if (speak) void speechPlayer.speak(answer, `${speechKeyPrefix}${finished.turnId}`, { summary: !!op }).then(goToSleep);
    else goToSleep();
  }, [matches, speechKeyPrefix]));

  // 낭독 실패(자동 재생 차단 · 엔진 오류)는 조용히 삼키지 않는다.
  const shownSpeechErrorRef = useRef<string | null>(null);
  useEffect(() => {
    const err = speech.key?.startsWith(speechKeyPrefix) ? speech.error : null;
    if (err && err !== shownSpeechErrorRef.current) showToast(err, 'error');
    shownSpeechErrorRef.current = err;
  }, [speech.error, speech.key, speechKeyPrefix, showToast]);

  // SSE 가 끊겼다 붙으면(대개 서버 재시작) 그 사이의 라이브 이벤트는 받지 못했다 — 서버는
  // 세션을 저장하지 않으므로 그만큼이 화면에서 통째로 빈다. 다시 읽어 매니저의 기록·상태로
  // 메꾼다. 이 재조회가 서버 메모리의 driver 도 이 사용자로 되돌려 이후 라이브가 이어진다.
  const { isConnected } = useBoardStream();
  // 마운트 시점은 "이미 붙어 있던" 것으로 친다 — 첫 렌더의 false→true 는 끊김이 아니라
  // 스트림이 처음 열리는 것이고, 거기에 반응하면 페이지를 열 때마다 기록을 두 번 읽는다.
  const wasConnectedRef = useRef(true);
  useEffect(() => {
    const reconnected = isConnected && !wasConnectedRef.current;
    wasConnectedRef.current = isConnected;
    if (reconnected) void load();
  }, [isConnected, load]);

  const blocks = useMemo(() => buildTranscript(events), [events, getLocale()]);
  const lastInput = lastUserInput(blocks);
  const inputRef = useRef<HTMLDivElement>(null);
  const pending = useMemo(() => pendingInteraction(blocks), [blocks, getLocale()]);

  // 상태는 "승인/입력 대기" 인데 트랜스크립트에 미결 카드가 없다 — permission/elicitation 행을
  // SSE 로 못 받은 경우(다른 화면에 있었거나 새로고침)다. history RPC 가 미결 요청을 다시
  // 실어 보내고, 매니저에 프로세스가 없으면 서버가 idle 로 되돌리므로 한 번 다시 읽으면
  // 둘 중 하나로 정리된다. 같은 상태 스냅샷에 대해 한 번만 시도한다(무한 재조회 방지).
  const status = live?.status || 'idle';
  // `ready` keeps the CLI process alive; unanswered async questions survive the turn.
  const canAnswerRequests = status === 'ready' || status === 'busy' || isWaitingStatus(status);
  const reconciledForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isWaitingStatus(status) || pending || loading) return;
    const marker = `${sessionId}:${live?.updated_at || ''}`;
    if (reconciledForRef.current === marker) return;
    reconciledForRef.current = marker;
    void load();
  }, [status, pending, loading, live?.updated_at, sessionId, load]);

  // 연결 — 프로세스가 없는 세션을 session/load 로 연다. 모델·모드 같은 설정 목록과 slash command 는
  // 어댑터가 살아 있어야 오므로, 페이지에 들어오면 idle 세션은 자동으로 한 번 연결한다(터미널에서
  // `--resume` 하는 것과 같다). closed/error 는 Connect 버튼으로만.
  const [connecting, setConnecting] = useState(false);
  // 연결 실패 사유를 화면에 **남겨 둔다**. 예전에는 토스트 한 번이 전부라, 그게 사라지면
  // "Connect 눌렀는데 실패" 말고는 아무 근거도 안 남았다(실측: codex 가 `thread … already
  // has an active writer` 라고 정확히 알려 주는데도 화면에는 그 말이 없었다). 서버도 같은
  // 사유를 세션 상태에 적지만, SSE 가 늦거나 유실돼도 눈에 남도록 여기서도 들고 있는다.
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connectErrorCode, setConnectErrorCode] = useState<string | null>(null);
  // 잠금을 쥔 **외부** 프로세스를 매니저가 특정한 경우에만 켜진다(`resume_locked_external`).
  // 그때만 "강제로 열기" 를 내놓는다 — 주인을 모르는 채로 강제 버튼을 보여 주면 눌러도
  // 아무 일이 없거나, 무엇을 죽이는지 말해 주지 못한 채 죽이게 된다.
  const [lockedByExternal, setLockedByExternal] = useState<string | null>(null);
  // 서버가 저장해 둔 오류 코드로도 판단한다. 예전엔 이 페이지의 Connect 가 실패한 순간에만 켜져서,
  // 세션을 다시 열면(상태가 error 라 자동 연결도 안 한다) 저장된 문구만 배너에 남고 버튼은 사라졌다.
  const canForceOpen = !!lockedByExternal || (status === 'error' && live?.last_error_code === 'resume_locked_external');
  const autoConnectedRef = useRef<string | null>(null);
  const connect = useCallback(async (force = false) => {
    setConnecting(true);
    setConnectError(null);
    setConnectErrorCode(null);
    setLockedByExternal(null);
    try {
      setLive(await api.openHostSession(managerId, cli, { session_id: sessionId, ...(force ? { force: true } : {}) }));
    } catch (err: any) {
      const message = err?.message || translate('Failed to connect to the session on the Runtime Host');
      setConnectError(message);
      setConnectErrorCode(err?.code ?? null);
      if (err?.code === 'resume_locked_external') setLockedByExternal(message);
      showToast(message, 'error');
    } finally {
      setConnecting(false);
    }
  }, [managerId, cli, sessionId, showToast]);

  // 강제 열기는 확인을 **반드시** 거친다. 잠금 주인은 이 세션 전용 프로세스가 아닐 수 있고
  // (실측: codex 의 주인은 Codex 앱의 공용 app-server 였다), 그러면 같은 프로세스가 물고
  // 있던 다른 작업까지 함께 끊긴다. 그래서 매니저가 알려 준 이름·PID 를 그대로 보여 준다.
  const forceConnect = useCallback(async () => {
    // 이 페이지에서 받은 실패 사유가 없으면(세션을 다시 연 경우) 서버가 저장해 둔 사유를 쓴다 —
    // 어느 쪽이든 매니저가 특정한 잠금 주인의 이름·PID 가 들어 있다.
    const reason = lockedByExternal
      || (live?.last_error_code === 'resume_locked_external' ? live.last_error : null);
    if (!reason) return;
    const ok = await confirm({
      title: translate('잠금을 쥔 프로세스를 종료하고 열까요?'),
      message: (
        <span>
          {reason}
          <br /><br />
          {translate('그 프로세스가 이 세션 말고 다른 작업도 하고 있었다면 그것까지 함께 중단됩니다.')}</span>
      ),
      danger: true,
      confirmLabel: translate('종료하고 열기'),
    });
    if (!ok) return;
    await connect(true);
  }, [confirm, connect, lockedByExternal, live?.last_error, live?.last_error_code]);
  useEffect(() => {
    if (loading || !live || connecting || !shouldAutoConnect(status)) return;
    const marker = `${managerId}/${cli}/${sessionId}`;
    if (autoConnectedRef.current === marker) return;
    autoConnectedRef.current = marker;
    void connect(false);
  }, [loading, live, connecting, status, managerId, cli, sessionId, connect]);

  // 스크롤 규칙(첫 진입 바닥 고정 · 근접 추종 · 비동기 높이 재고정)은 chat 방·미션
  // 대화·미션 step 세션과 같은 훅이 맡는다.
  const { atBottom: follow, scrollToBottom, preserveScrollPosition } = useConversationScroll({
    scrollRef,
    contentRef,
    resetKey: `${managerId}/${cli}/${sessionId}`,
    tailKey: blocks.at(-1)?.key ?? null,
    contentKey: `${blocks.length}:${nextHistoryBefore ?? ''}:${loadingOlder}`,
    ready: !loading && blocks.length > 0,
    onLoadOlder: nextHistoryBefore && !loading && !loadingOlder ? loadOlder : undefined,
    // Live replies can arrive during the read; capture the reader's position when the page is ready.
    anchorOnLoadOlder: false,
  });

  async function loadOlder() {
    if (!nextHistoryBefore || olderPendingRef.current || loading) return;
    const generation = historyGenerationRef.current;
    const before = nextHistoryBefore;
    olderPendingRef.current = true;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const detail = await api.getHostSession(managerId, cli, sessionId, before);
      if (generation !== historyGenerationRef.current) return;
      preserveScrollPosition();
      setEvents((current) => {
        const seen = new Set(current.map((event) => event.id));
        return [...(detail.events ?? []).filter((event) => !seen.has(event.id)), ...current];
      });
      setNextHistoryBefore(detail.next_before === before ? null : detail.next_before ?? null);
      setError(null);
    } catch (err: any) {
      if (generation === historyGenerationRef.current) setOlderError(err?.message || translate('Failed to load the session from the Runtime Host'));
    } finally {
      if (generation === historyGenerationRef.current) {
        olderPendingRef.current = false;
        setLoadingOlder(false);
      }
    }
  }

  const busy = status === 'busy' || isWaitingStatus(status) || status === 'starting';
  const title = live?.title || summary?.title || '';
  const cwd = live?.cwd || summary?.cwd || '';
  // 계정 표시 — Credential 이름은 서버가 id 만 주므로 호스트의 CLI 설정에서 합친다.
  const authView = useMemo(
    () => describeSessionAuth(live?.auth, host?.cli_settings?.[cli]?.name),
    [live?.auth, host, cli, getLocale()],
  );
  // 이 세션의 선택지는 이 세션의 것이다(뜰 때의 어댑터·코어·로그인). 호스트 목록(새 세션 화면)에 올리지
  // 않는다 — 서버가 매니저에 새 세션의 목록을 따로 묻는다(src/cli/hostModels.ts).
  const configOptions = live?.config_options ?? [];
  const commands = live?.available_commands ?? [];
  const runSessionCommand = useCallback(async (action: 'new_conversation' | 'sessions', title: string) => {
    if (action === 'sessions') {
      navigate(`/sessions/${encodeURIComponent(managerId)}`);
      return;
    }
    const opened = await api.newHostConversation(managerId, cli, sessionId, title);
    window.dispatchEvent(new Event(AGENT_SESSIONS_CHANGED_EVENT));
    if (viewActiveRef.current) navigate(sessionPath('', managerId, cli, opened.session_id), keepFrame ? { state: KEEP_FRAME } : undefined);
  }, [managerId, cli, sessionId, navigate, keepFrame]);
  // 어댑터가 mode 를 config option 으로도 주면(category 'mode') 그쪽을 쓰고 옛 mode 셀렉트는 숨긴다.
  const showLegacyModeSelect = !!live && live.available_modes.length > 0 && !configOptions.some((o) => o.category === 'mode');

  // 깨어난 뒤 처음 말로 보내는 요청에는 음성 대화 안내 한 줄을 붙인다(깨어날 때마다 한 번).
  const notedWakeRef = useRef(0);
  const send = useCallback(async (prompt: SessionPrompt) => {
    lastPromptSpokenRef.current = !!prompt.spoken;
    let text = prompt.text;
    const { wokeAt } = wakeStore.state;
    if (prompt.spoken && text && wakeRefs.current.awake && notedWakeRef.current !== wokeAt) {
      notedWakeRef.current = wokeAt;
      text = withWakeNote(text);
    }
    const images = prompt.images.map(({ file }) => file);
    // 낙관적 에코는 텍스트만 싣는다 — 이미지는 턴이 열리면 매니저가 image 이벤트로 되돌려 준다.
    // 텍스트와 함께 보냈을 때 이미지가 있다는 사실이 사라지면 "보냈는데 안 보인다"가 되므로 장수를 함께 적는다.
    const imageNote = images.length ? translate('🖼 {0}장 첨부', { 0: images.length }) : '';
    const optimisticText = text && imageNote ? `${text}\n${imageNote}` : text || (imageNote ? translate('{0} 전송', { 0: imageNote }) : '');
    try {
      const result = await api.promptHostSession(managerId, cli, sessionId, text, images);
      ownTurnIdsRef.current.add(result.turn_id);
      setLive(result.live);
      setEvents((prev) => appendLiveEvent(prev, {
        id: `local:${result.turn_id}`, seq: 0, turn_id: result.turn_id, type: 'user_prompt', payload: { text: optimisticText }, created_at: new Date().toISOString(),
      }));
      // 내가 보낸 프롬프트는 이력을 읽던 중이었어도 따라간다 — 내 발화의 결과를 보려고
      // 보낸 것이므로. 새 항목 추종(근접할 때만)과는 다른 축이다.
      scrollToBottom('auto');
    } catch (err: any) {
      showToast(err?.message || translate('Failed to send the prompt'), 'error');
      throw err;
    }
  }, [managerId, cli, sessionId, showToast]);

  // 등록을 알리는 짧은 프롬프트 — 지침 전문은 Agent Manager 가 이 턴 앞에 붙이거나 시스템 지침으로 넣는다.
  const sendBrief = useCallback((name: string) => {
    void send({ text: operatorRegistrationNotice(name), images: [] }).catch(() => undefined); // 실패는 send 가 토스트로 알린다
  }, [send]);

  // 깨어 있는 동안 컴포저의 대화 모드와 잇는다.
  const wakeBinding = useMemo<VoiceWakeBinding | null>(() => {
    if (!thisOperator) return null;
    const id = thisOperator.id;
    return {
      name: thisOperator.name,
      awake: awakeHere,
      activationKey: wake.wokeAt,
      takeFirstPrompt: () => wakeStore.takeFirstPrompt(id),
      transformUtterance: (heard) => {
        if (isFillerUtterance(heard)) return null;
        const match = matchWake(heard, wakeRefs.current.operators);
        if (!match) return heard;
        if (match.operator.id === id) {
          // 부르기만 해도 operator 가 듣고 있다고 직접 답한다.
          return heard;
        }
        // 다른 operator 를 불렀다 — 그쪽이 깨어난다.
        playEarcon('wake');
        wakeStore.wake(match.operator.id, heard);
        navigate(sessionPath(``, match.operator.manager_id, match.operator.cli, match.operator.session_id), { state: KEEP_FRAME });
        return null;
      },
      onSleep: () => {
        playEarcon('sleep');
        wakeStore.sleep(id);
      },
    };
  }, [thisOperator, awakeHere, wake.wokeAt, navigate, accountId, getLocale()]);

  const decide = useCallback(async (requestId: string, optionId: string | null) => {
    setDecidingRequestId(requestId);
    try {
      setLive(await api.decideHostSessionPermission(managerId, cli, sessionId, requestId, optionId));
    } catch (err: any) {
      showToast(err?.message || translate('Failed to answer the permission request'), 'error');
    } finally {
      setDecidingRequestId(null);
    }
  }, [managerId, cli, sessionId, showToast]);

  const answerElicitation = useCallback(async (elicitationId: string, action: 'accept' | 'decline' | 'cancel', content: Record<string, unknown> | null) => {
    setDecidingRequestId(elicitationId);
    try {
      setLive(await api.answerHostSessionElicitation(managerId, cli, sessionId, elicitationId, action, content));
    } catch (err: any) {
      showToast(err?.message || translate('Failed to send your answer'), 'error');
    } finally {
      setDecidingRequestId(null);
    }
  }, [managerId, cli, sessionId, showToast]);

  // 전사의 이미지 바이트. `<img src>` 는 Authorization 헤더를 못 보내므로 전사가 URL 이
  // 아니라 Blob 을 받아 쓴다 — 토큰을 쿼리로 노출하는 두 번째 인증 경로를 만들지 않기 위해서다.
  const loadImage = useCallback(
    (imageRef: string, signal?: AbortSignal) => api.getHostSessionImage(managerId, cli, sessionId, imageRef, signal),
    [managerId, cli, sessionId],
  );
  // 에이전트가 답에 경로로 적은 미리보기 파일(`![alt](E:/…png)`, `[보고서](./report.html)`) — 매니저가 그 장비에서 읽어 준다.
  // 상대 경로의 기준으로 화면이 아는 cwd 를 함께 보낸다(살아 있는 세션이면 매니저가 자기 cwd 를 쓴다).
  const openReportMedia = useCallback(
    (report: string, assets: string[], signal: AbortSignal) => api.openReportMedia(managerId, cli, sessionId, report, assets, signal),
    [managerId, cli, sessionId],
  );
  const loadLocalImage = useCallback(
    (path: string, signal?: AbortSignal) => api.getHostSessionLocalImage(managerId, cli, sessionId, path, cwd, signal),
    [managerId, cli, sessionId, cwd],
  );
  // 답에 경로로 적은 영상 — 같은 경로 규칙으로 매니저가 조각을 읽어 주고, 전사가 끝까지 모아 재생한다.
  const loadLocalVideo = useCallback(
    (path: string, options?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal }) =>
      api.getHostSessionLocalVideo(managerId, cli, sessionId, path, cwd, options),
    [managerId, cli, sessionId, cwd],
  );
  const loadLocalVideoPreview = useCallback(
    (path: string, options?: { signal?: AbortSignal }) =>
      api.getHostSessionLocalVideoPreview(managerId, cli, sessionId, path, cwd, options),
    [managerId, cli, sessionId, cwd],
  );
  const loadLocalModel = useCallback<LocalModelLoader>(
    (path, options) => api.getHostSessionLocalModel(managerId, cli, sessionId, path, cwd, options),
    [managerId, cli, sessionId, cwd],
  );

  const setConfigOption = useCallback(async (configId: string, value: string | boolean) => {
    try {
      await api.setHostSessionConfigOption(managerId, cli, sessionId, configId, value);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to change the setting'), 'error');
    }
  }, [managerId, cli, sessionId, showToast]);

  const cancel = useCallback(async () => {
    try {
      await api.cancelHostSession(managerId, cli, sessionId);
      showToast(translate('Cancel requested'), 'info');
    } catch (err: any) {
      showToast(err?.message || translate('Failed to cancel'), 'error');
    }
  }, [managerId, cli, sessionId, showToast]);

  /**
   * 세션 프로세스를 죽이고 같은 세션 id 로 다시 띄운다.
   *
   * 살아 있는 프로세스는 **기동 시점의 CLI 상태**를 물고 있다 — CLI 를 올려도 그
   * 프로세스가 아는 모델 목록·기능은 옛 바이너리의 것이고, 다시 띄우기 전에는 바뀌지
   * 않는다. 기록은 CLI 홈에 있어서 대화는 이어진다.
   */
  const restart = useCallback(async (settings?: AgentSessionRestartSettings) => {
    if (restartPendingRef.current) return;
    restartPendingRef.current = true;
    setRestarting(true);
    const generation = historyGenerationRef.current;
    try {
      if (settings && !(await confirm({
        title: translate('Restart required'),
        message: translate('Applying this setting requires restarting the session process. Conversation history is kept, but an active turn will be interrupted. Restart now?'),
        confirmLabel: translate('Yes, restart'), cancelLabel: translate('Cancel'), danger: false,
      }))) return;
      if (generation !== historyGenerationRef.current) return;
      const next = await api.restartHostSession(managerId, cli, sessionId, settings);
      if (generation !== historyGenerationRef.current) return;
      setLive(next);
      setConnectError(null);
      setConnectErrorCode(null);
      showToast(translate('Restarting the session process…'), 'info');
    } catch (err: any) {
      showToast(err?.message || translate('Failed to restart'), 'error');
    } finally {
      restartPendingRef.current = false;
      setRestarting(false);
    }
  }, [managerId, cli, sessionId, showToast, confirm, setLive]);

  // 대화가 없던 세션은 기록이 없어 CLI 가 다시 열지 못한다(claude: "Resource not found"). 같은 폴더와 설정으로 새로 연다.
  // 기록을 아직 읽지 못했으면 있는 것으로 본다.
  const hasConversation = loading || !!error || !!nextHistoryBefore || blocks.some((block) => block.kind === 'prompt');
  const reopenEmpty = useCallback(async () => {
    if (restartPendingRef.current) return;
    restartPendingRef.current = true;
    setRestarting(true);
    try {
      await runSessionCommand('new_conversation', title);
      await api.closeHostSession(managerId, cli, sessionId).catch(() => undefined);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to restart'), 'error');
    } finally {
      restartPendingRef.current = false;
      setRestarting(false);
    }
  }, [runSessionCommand, title, managerId, cli, sessionId, showToast]);

  const missingCredential = (status === 'error' && live?.last_error_code === 'credential_not_found')
    || connectErrorCode === 'credential_not_found';
  const repairCredential = useCallback(async () => {
    setConnecting(true);
    try {
      setLive(await api.repairHostSessionCredential(managerId, cli, sessionId));
      setConnectError(null);
      setConnectErrorCode(null);
      showToast(translate('Reconnecting with the current CLI login settings…'), 'info');
    } catch (err: any) {
      showToast(err?.message || translate('Failed to replace the missing credential'), 'error');
    } finally {
      setConnecting(false);
    }
  }, [managerId, cli, sessionId, showToast]);

  const setMode = useCallback(async (modeId: string) => {
    try {
      await api.setHostSessionMode(managerId, cli, sessionId, modeId);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to change mode'), 'error');
    }
  }, [managerId, cli, sessionId, showToast]);

  const close = useCallback(async () => {
    if (!(await confirm({ title: translate('Stop the agent process?'), message: translate('The CLI process on the Runtime Host stops. The session stays in the CLI\'s history and reopens on your next prompt.'), danger: false, confirmLabel: translate('Stop') }))) return;
    try {
      setLive(await api.closeHostSession(managerId, cli, sessionId));
    } catch (err: any) {
      showToast(err?.message || translate('Failed to stop'), 'error');
    }
  }, [confirm, managerId, cli, sessionId, showToast]);

  if (error && !live && !summary) {
    return (
      <>
        <PageHeader title={translate('Session')} actions={<Button variant="secondary" size="sm" onClick={() => navigate(`/sessions/${managerId}`)}>{translate('Back to list')}</Button>} />
        <div style={{ padding: 20 }}><ErrorState message={error} onRetry={() => void load()} /></div>
      </>
    );
  }

  const authProblem = !!live?.last_error && /auth|login|credential/i.test(live.last_error);
  const composerHint = isWaitingStatus(status)
    ? (pending
      ? (pending.kind === 'elicitation' ? translate('The agent is asking you something above — answer it to continue.') : translate('The agent is waiting for your decision on the permission request above.'))
      : translate('The Runtime Host reports a pending request — fetching it… If it does not appear, Stop the agent process and prompt again.'))
    : status === 'error' && authProblem
      ? translate('{0} on {1} is not signed in. Log in on the host, or bind a credential in this CLI\'s settings (list page → CLI settings).', { 0: runtimeLabel(cli), 1: host?.name || translate('the host') })
    : connecting || status === 'starting'
      ? translate('Connecting to {0} on {1}… settings appear once the session is open.', { 0: runtimeLabel(cli), 1: host?.name || translate('the host') })
    : status === 'idle' || status === 'closed'
      ? translate('No live process — Connect, or send a prompt, to start {0} on {1} and resume this session.', { 0: runtimeLabel(cli), 1: host?.name || translate('the host') })
      : status === 'error' && live?.last_error
        ? translate('Last error: {0}', { 0: live.last_error })
        : null;

  const displayTitle = thisOperator?.name ?? sessionDisplayTitle({ title, cli, session_id: sessionId });
  const hostName = host?.name || live?.manager_name || managerId.slice(0, 8);
  const { primary: headerOptions, secondary: menuOptions } = splitHeaderConfigOptions(configOptions);
  // 여는 중(starting)에만 잠근다. 턴 중이나 승인 대기 중에도 어댑터는 변경을 받아들이고,
  // 오히려 그때가 가장 바꾸고 싶은 순간이다(계속 묻는 게 번거로워 "Approve for me" 로 옮기는 경우).
  const controlsDisabled = status === 'starting' || restarting;
  const selectStyle: React.CSSProperties = {
    padding: '4px 8px', borderRadius: tokens.radii.md, border: `1px solid ${tokens.colors.border}`,
    background: tokens.colors.surface, color: tokens.colors.textPrimary, fontSize: 12,
  };
  // 어댑터가 준 세션 설정(모델·reasoning·mode …) — 헤더와 메뉴가 같은 컨트롤을 쓴다.
  const renderConfigControl = (option: AgentSessionConfigOption) => {
    if (option.type === 'boolean') {
      return (
        <label title={option.description} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: tokens.colors.textSecondary, cursor: controlsDisabled ? 'not-allowed' : 'pointer' }}>
          <RuntimeOptionControl option={option} value={option.current_value} disabled={controlsDisabled}
            onChange={(value) => void setConfigOption(option.config_id, value)} />
          {option.name}
        </label>
      );
    }
    if (option.type !== 'select') return null;
    return <RuntimeOptionControl option={option} value={option.current_value}
      disabled={controlsDisabled} style={selectStyle}
      onChange={(value) => void setConfigOption(option.config_id, value)} />;
  };

  return (
    <>
      <header
        className="awb-session-header"
        style={{ position: 'relative', background: tokens.gradients.surfaceCard, borderBottom: `1px solid ${tokens.colors.border}`, padding: '8px 16px', flexShrink: 0 }}
      >
        {/* 늘 보이는 것은 정체(제목 · 호스트 · CLI) · 상태 · mode/model/effort · 연결 동작뿐이다.
            폴더 · 세션 id · 로그인 · 덜 쓰는 설정과 동작은 햄버거 메뉴로 접는다 — 폭은 화면이 아니라
            헤더 자신의 폭(container query)으로 판단해 사이드바·패널이 열려도 같은 규칙으로 접힌다. */}
        <div className="awb-session-bar">
          <div className="awb-session-identity">
            <button
              type="button"
              onClick={() => navigate(`/sessions/${managerId}`)}
              aria-label={translate('Back to sessions')}
              title={translate('Back to sessions')}
              style={{ border: 'none', background: 'transparent', color: tokens.colors.textSecondary, cursor: 'pointer', fontSize: 16, padding: '0 4px' }}
            >
              ←
            </button>
            <div className="awb-session-heading">
              <span className="awb-session-title" style={{ color: tokens.colors.textPrimary }} title={displayTitle}>{displayTitle}</span>
              <span className="awb-session-subtitle" style={{ color: tokens.colors.textSecondary }}>
                <span title={hostName}>{hostName}</span>
                <CliBadge cli={cli} />
              </span>
            </div>
            <span className="awb-session-status">
              <StatusPill status={status} />
            </span>
          </div>
          {(headerOptions.length > 0 || showLegacyModeSelect) && (
            <div className="awb-session-controls">
              {showLegacyModeSelect && live && (
                <label className="awb-session-control" data-category="mode">
                  <span style={{ color: tokens.colors.textMuted }}>{translate('Mode')}</span>
                  <select
                    aria-label={translate('Session mode')}
                    value={live.current_mode || ''}
                    disabled={controlsDisabled}
                    onChange={(e) => void setMode(e.target.value)}
                    style={selectStyle}
                  >
                    {!live.current_mode && <option value="">{translate('mode…')}</option>}
                    {live.available_modes.map((m) => <option key={m.id} value={m.id} title={m.description}>{m.name}</option>)}
                  </select>
                </label>
              )}
              {headerOptions.map((option) => (
                <label key={option.config_id} className="awb-session-control" data-category={option.category}>
                  <span style={{ color: tokens.colors.textMuted }}>{headerControlLabel(option)}</span>
                  {renderConfigControl(option)}
                </label>
              ))}
            </div>
          )}
          <div className="awb-session-actions">
            {speakingHere && (
              <Button variant="secondary" size="sm" onClick={() => speechPlayer.stop()} title={translate('지금 읽는 것을 멈춥니다')}>{translate('■ Stop reading')}</Button>
            )}
            {canConnect(status) && !connecting && (
              <Button variant="primary" size="sm" onClick={() => void connect(false)} title={translate('Start the CLI process for this session on the Runtime Host and load its settings')}>
                {status === 'error' ? translate('Reconnect') : translate('Connect')}
              </Button>
            )}
            {(connecting || status === 'starting') && <Button variant="secondary" size="sm" disabled loading>{translate('Connecting…')}</Button>}
            {(status === 'ready' || busy || status === 'error') && <Button variant="secondary" size="sm" onClick={() => void close()}>{translate('Stop')}</Button>}
            <SessionHeaderMenu>
              {(closeMenu) => (
                <>
                  <SessionMenuSection title={translate('Usage limits')}>
                    <SessionUsageLimits events={usageEvents} variant="details" />
                  </SessionMenuSection>
                  <SessionMenuSection title={translate('Session')}>
                    <dl className="awb-session-menu-facts">
                      <MenuFact term="Host">{hostName}</MenuFact>
                      <MenuFact term="CLI">{runtimeLabel(cli)}</MenuFact>
                      <MenuFact term="Folder" mono>{cwd || translate('(cwd unknown)')}</MenuFact>
                      <MenuFact term="Session" mono>{sessionId}</MenuFact>
                      {/* 이 세션이 어떤 계정으로 도는지 — 어댑터가 알려 줄 때만 나온다(모르면 아무것도 그리지 않는다) */}
                      {authView && (
                        <MenuFact term="Login" title={authView.title} tone={authView.tone} data-session-auth={live?.auth?.source ?? ''}>
                          <span aria-hidden="true">{live?.auth?.source === 'credential' ? '🔑 ' : '👤 '}</span>{authView.text}
                        </MenuFact>
                      )}
                      {thisOperator && <MenuFact term="Operator">★ {thisOperator.name}</MenuFact>}
                    </dl>
                  </SessionMenuSection>
                  <SessionMenuSection title={translate('Process settings')}>
                    <SessionProcessSettings managerId={managerId} cli={cli} sessionId={sessionId} disabled={controlsDisabled}
                      onChange={(settings) => { closeMenu(); void restart(settings); }} />
                  </SessionMenuSection>
                  {menuOptions.length > 0 && (
                    <SessionMenuSection title={translate('Settings')}>
                      {menuOptions.map((option) => (option.type === 'boolean'
                        ? <div key={option.config_id} className="awb-session-menu-field">{renderConfigControl(option)}</div>
                        : (
                          <label key={option.config_id} className="awb-session-menu-field" style={{ color: tokens.colors.textSecondary }}>
                            <span>{option.name}</span>
                            {renderConfigControl(option)}
                          </label>
                        )))}
                    </SessionMenuSection>
                  )}
                  <SessionMenuSection title={translate('Actions')}>
                    <SessionPin key={managerId + cli + sessionId} managerId={managerId} cli={cli} sessionId={sessionId} />
                    <SessionMenuItem icon="↗" label={translate('Local web preview')} onSelect={() => {
                      closeMenu();
                      window.open(webPreviewPath, '_blank', 'noopener,noreferrer');
                    }} />
                    {/* 프로세스만 다시 띄운다. CLI 를 올린 뒤 새 모델·기능이 보이지 않을 때 쓰는
                        정식 경로다 — 살아 있는 프로세스는 기동 시점의 CLI 를 계속 물고 있다.
                        여는 중(starting)에만 잠근다: 턴 중이라도 운영자가 일부러 죽이려는 것일 수
                        있고, 그걸 막으면 멈춘 세션을 되살릴 길이 없어진다. */}
                    <SessionMenuItem
                      icon="⟳"
                      label={translate('Restart process')}
                      disabled={controlsDisabled}
                      title={
                        status === 'starting'
                          ? translate('이미 프로세스를 여는 중입니다.')
                          : translate('세션 프로세스를 다시 띄웁니다. 대화 기록은 CLI 홈에 있어 그대로 이어지고, ') +
                            translate('새 프로세스는 지금 디스크에 있는 CLI 를 씁니다 — CLI 를 올린 뒤 새 모델이 안 보일 때 쓰세요. ') +
                            translate('진행 중인 턴이 있으면 끊깁니다.')
                      }
                      onSelect={() => { closeMenu(); void restart(); }}
                    />
                    <SessionMenuItem icon="↻" label={translate('Reload transcript')} title={translate('Reload the transcript from the Runtime Host')} onSelect={() => { closeMenu(); void load(); }} />
                    <SessionMenuItem icon="＋" label={translate('New session')} title={translate('Start another session with this session\'s Host, folder and settings')}
                      onSelect={() => { closeMenu(); onNew({ managerId, cli, sessionId, cwd, liveConfig: configOptions }); }} />
                    {ttsReady && (
                      <SessionMenuItem
                        icon={readReplies ? '🔊' : '🔈'}
                        label={readReplies ? translate('Read replies aloud: on') : translate('Read replies aloud: off')}
                        pressed={readReplies}
                        title={readReplies
                          ? translate('턴이 끝나면 답을 소리로 읽습니다 — 누르면 끕니다')
                          : translate('턴이 끝나면 답을 소리로 읽게 합니다 — 꺼져 있어도 🎙 로 물은 답은 읽습니다')}
                        onSelect={() => {
                          const next = !readReplies;
                          setReadReplies(next);
                          // 이 클릭이 사용자 제스처다 — 나중에(턴이 끝났을 때) 제스처 없이 재생할 수 있게 깨워 둔다.
                          if (next) speechPlayer.unlock();
                        }}
                      />
                    )}
                    {thisOperator && voiceConfig?.live?.provider && voiceConfig.live.provider !== 'none' && (
                      <SessionMenuItem
                        icon="☎" label={translate('Live conversation')} title={translate('Open voice assistant')}
                        onSelect={() => { closeMenu(); navigate('/voice?' + new URLSearchParams({ operator: thisOperator.id, account: thisOperator.account_id || accountId })); }}
                      />
                    )}
                    {canManageOperators && (
                      <SessionMenuItem
                        icon={thisOperator ? '★' : '☆'}
                        label={thisOperator ? translate('Operator "{0}"…', { 0: thisOperator.name }) : translate('Make operator…')}
                        pressed={!!thisOperator}
                        disabled={!thisOperator && busy}
                        title={thisOperator
                          ? translate('이 세션은 operator "{0}" 입니다 — 이름·별칭을 고치거나 해제합니다', { 0: thisOperator.name })
                          : busy ? translate('턴이 끝난 뒤에 등록할 수 있습니다(지침을 다음 프롬프트로 보냅니다)') : translate('이 세션에 이름을 붙여 operator 로 등록합니다 — "헤이 <이름>" 으로 부르면 깨어납니다')}
                        onSelect={() => { closeMenu(); setOperatorDialogOpen(true); }}
                      />
                    )}
                  </SessionMenuSection>
                </>
              )}
            </SessionHeaderMenu>
          </div>
        </div>
        <SessionUsageLimits events={usageEvents} />
      </header>

      {/* 오류 배너 — 서버가 상태에 적어 둔 사유(last_error)와, 그게 도착하기 전의
          연결 실패 사유(connectError) 중 있는 것을 보여 준다. 둘 다 비어 있을 때만 숨긴다. */}
      {((status === 'error' && live?.last_error) || connectError) && (
        <div role="alert" style={{ padding: '8px 16px', fontSize: 12, color: tokens.colors.dangerLight, background: `${alpha(tokens.colors.dangerBg, 0x66)}`, borderBottom: `1px solid ${tokens.colors.border}`, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 0 }}>{missingCredential
            ? translate('This session\'s saved credential no longer exists. Choose a login in CLI settings, then reconnect using those settings.')
            : (status === 'error' && live?.last_error) || connectError}</span>
          {missingCredential && (
            <Button variant="secondary" size="sm" disabled={connecting || !canPrompt(status)} onClick={() => void repairCredential()}>
              {translate('Reconnect using CLI settings')}</Button>
          )}
          {canForceOpen && !connecting && (
            <Button variant="secondary" size="sm" onClick={() => void forceConnect()} title={translate('잠금을 쥔 프로세스를 종료하고 이 세션을 엽니다')}>
              {translate('강제로 열기…')}</Button>
          )}
        </div>
      )}

      {/* 로그인은 프로세스의 env 라, 없이 뜬 세션은 다시 시작할 때까지 그대로다. */}
      {canAnswerRequests && live?.logins_missing && (
        <div role="status" data-logins-missing style={{ padding: '8px 16px', fontSize: 12, color: tokens.colors.warningLight, background: `${alpha(tokens.colors.warningBg, 0x66)}`, borderBottom: `1px solid ${tokens.colors.border}`, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 0 }}>{hasConversation
            ? translate('This session runs without the logins AWB adds, such as git hosts and npm, because AWB could not fetch them ({0}). Restart it to fetch them again.', { 0: live.logins_missing })
            : translate('This session runs without the logins AWB adds, such as git hosts and npm, because AWB could not fetch them ({0}). Open it again to fetch them.', { 0: live.logins_missing })}</span>
          <Button variant="secondary" size="sm" disabled={controlsDisabled || busy} onClick={() => void (hasConversation ? restart() : reopenEmpty())}>
            {hasConversation ? translate('Restart') : translate('Open again')}</Button>
        </div>
      )}

      <SessionProposalCards
        proposals={proposals}
        showTarget={(p) => !(p.target.manager_id === managerId && p.target.cli === cli && p.target.session_id === sessionId)}
      />

      {!loading && (
        <SessionLastInput
          input={lastInput} inputRef={inputRef} scrollRef={scrollRef} follow={follow}
          hasOlder={!!nextHistoryBefore} loadingOlder={loadingOlder} error={olderError} loadOlder={loadOlder}
        />
      )}
      <div className="awb-session-transcript" ref={scrollRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px 20px 24px' }}>
        {olderError && <div role="alert" style={{ color: tokens.colors.dangerLight, fontSize: 12, marginBottom: 8 }}>{olderError}</div>}
        {nextHistoryBefore && (
          <Button variant="ghost" size="sm" disabled={loadingOlder || loading} onClick={() => void loadOlder()}>
            {loadingOlder ? translate('Loading…') : translate('이전 기록 더 보기')}
          </Button>
        )}
        {loading && events.length === 0 ? (
          <div style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('Reading the session from the Runtime Host…')}</div>
        ) : blocks.length === 0 ? (
          <div style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('No transcript yet. Send your first prompt.')}</div>
        ) : (
          <div ref={contentRef}>
          <SessionTranscript
            blocks={blocks}
            lastInput={lastInput ? { key: lastInput.key, ref: inputRef } : undefined}
            decidingRequestId={decidingRequestId}
            onDecidePermission={(requestId, optionId) => void decide(requestId, optionId)}
            onAnswerElicitation={(elicitationId, action, content) => void answerElicitation(elicitationId, action, content)}
            permissionsEnabled={canAnswerRequests}
            loadImage={loadImage}
            openReportMedia={openReportMedia}
            loadLocalImage={loadLocalImage}
            loadLocalVideo={loadLocalVideo}
            loadLocalVideoPreview={loadLocalVideoPreview}
            loadLocalModel={loadLocalModel}
            webPreviewPath={webPreviewPath}
          />
          </div>
        )}
      </div>

      {!follow && (
        <button
          type="button"
          onClick={() => scrollToBottom('auto')}
          style={{
            alignSelf: 'center', marginTop: -36, marginBottom: 8, fontSize: 11.5, padding: '4px 10px', borderRadius: 999,
            border: `1px solid ${tokens.colors.border}`, background: tokens.colors.surfaceCard, color: tokens.colors.textSecondary, cursor: 'pointer', zIndex: 1,
          }}
        >
          {translate('↓ 최신으로')}</button>
      )}

      <SessionComposer
        key={sessionDraftKey(accountId, managerId, cli, sessionId)}
        draftKey={sessionDraftKey(accountId, managerId, cli, sessionId)}
        workspace={workspace}
        disabled={false}
        busy={busy}
        placeholder={pending ? (pending.kind === 'elicitation' ? translate('Answer the question above…') : translate('Answer the permission request above…')) : canPrompt(status) ? translate('Send a prompt to {0}…', { 0: runtimeLabel(cli) }) : translate('{0} is working — type to add to the current turn…', { 0: runtimeLabel(cli) })}
        hint={composerHint}
        commands={commands}
        cli={cli}
        onSessionCommand={runSessionCommand}
        onSend={send}
        onCancel={() => void cancel()}
        voiceInput={voiceConfig?.stt.ready ? { liveCaptions: voiceConfig.stt.provider === 'local', wake: wakeBinding } : null}
      />
      {canManageOperators && (
        <OperatorDialog
          open={operatorDialogOpen}
          onClose={() => setOperatorDialogOpen(false)}
          operator={thisOperator}
          session={{ manager_id: managerId, cli, session_id: sessionId, cwd, title }}
          onSaved={(saved, { created, sendBrief: brief }) => {
            if (brief) sendBrief(saved.name);
            showToast(created ? translate('"{0}" 을(를) operator 로 등록했습니다 — "헤이 {1}" 으로 부르세요.', { 0: saved.name, 1: saved.name }) : translate('Operator 를 고쳤습니다.'), 'success');
          }}
          onRemoved={() => showToast(translate('Operator 등록을 해제했습니다 — 세션은 그대로 남습니다.'), 'info')}
        />
      )}
    </>
  );
}

// ─── 라우트 컨테이너 ────────────────────────────────────────────────────────

export default function SessionsPage() {
  useLocale();
  const { managerId, cli, sessionId } = useParams<{ managerId?: string; cli?: string; sessionId?: string }>();
  const { currentAccountId } = useAuth();
  const accountId = currentAccountId || '';
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { hosts, loading, error, reload } = useAgentSessionsNav(accountId ?? null);
  const [newOpen, setNewOpen] = useState(false);
  const [newInitialCwd, setNewInitialCwd] = useState<string | undefined>();
  const [newSource, setNewSource] = useState<NewSessionSource | undefined>();

  useEffect(() => {
    if (searchParams.get('new') !== '1') return;
    // Another surface's session screen (business task) passes the session to copy in the navigation state.
    setNewInitialCwd(undefined);
    setNewSource((location.state as { newSessionSource?: NewSessionSource } | null)?.newSessionSource);
    setNewOpen(true);
    const next = new URLSearchParams(searchParams);
    next.delete('new');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, location.state]);

  const openNew = useCallback(() => { setNewInitialCwd(undefined); setNewSource(undefined); setNewOpen(true); }, []);
  const openNewWithCwd = useCallback((cwd: string) => { setNewInitialCwd(cwd); setNewSource(undefined); setNewOpen(true); }, []);
  const openNewFromSession = useCallback((source: NewSessionSource) => { setNewInitialCwd(undefined); setNewSource(source); setNewOpen(true); }, []);

  if (!accountId) return null;
  const host = managerId ? hosts.find((h) => h.manager_id === managerId) ?? null : null;

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {managerId && cli && sessionId ? (
        <SessionView key={`${managerId}/${cli}/${sessionId}`} accountId={accountId} managerId={managerId} cli={cli} sessionId={sessionId} host={host} onNew={openNewFromSession} />
      ) : managerId ? (
        <HostProjectsView key={managerId} accountId={accountId} managerId={managerId} host={host} onNew={openNew} onNewWithCwd={openNewWithCwd} />
      ) : (
        <HostsIndex accountId={accountId} hosts={hosts} loading={loading} error={error} onReload={reload} onNew={openNew} />
      )}
      <NewSessionModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        hosts={hosts}
        initialManagerId={managerId}
        initialCli={cli}
        initialCwd={newInitialCwd}
        source={newSource}
        onCreated={(liveSession) => {
          setNewOpen(false);
          navigate(sessionPath(``, liveSession.manager_id, liveSession.cli, liveSession.session_id));
        }}
      />
    </div>
  );
}
