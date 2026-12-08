import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { tokens, alpha } from '../tokens';
import { renderMarkdown } from './common/Markdown';
import { ErrorState } from './common';
import { useBoardStream, useBoardStreamEvent } from '../contexts/BoardStreamContext';
import { useCloseArtifactPanel } from '../contexts/ArtifactPanelContext';
import { canOpenTicket, ticketPath } from '../utils/ticketPath';
import { ticketStatusLabel } from '../tickets/status';
import { assigneeDisplayName } from '../tickets/assignee';
import { useHostNames } from '../runtime/useHostNames';

/**
 * 티켓 Artifact 상세 (에픽 bf65ca00 · Phase 1 · S3).
 *
 * 채팅/코멘트 티켓 카드(TicketRefCard) 클릭 시 우측 Artifact 패널 본문으로 주입되는
 * 경량 read-only 뷰다. 편집기인 TicketPanel(20+ props·Tickets 페이지 결합)을 그대로 끌어오지
 * 않고, 같은 프리미티브(tokens·renderMarkdown·배지)로 상세를 읽기 전용 렌더한다 —
 * 대화 맥락을 유지한 채 상세를 확인하는 Phase 1 목적에 맞춘 최소 표면. 편집/승인/결과물
 * 카드 등 처리 액션은 후속(F-2)에서 확장한다.
 *
 * 컨테이너/뷰 분리: 순수 <TicketArtifactView>(state props)로 상태별(로딩·오류·로드)
 * 마크업을 react-dom/server 로 회귀 테스트하고(jsdom 없이), fetch·부수효과는 컨테이너가
 * 담당한다(ArtifactPanel 선례).
 *
 * "티켓 열기" 버튼(티켓 7815a958): 뷰는 onOpen 콜백이 주어질 때만 버튼을 렌더한다
 * (ErrorState 의 onRetry 와 동일한 선택적 렌더 관례). 티켓은 계정 하나의
 * 풀에 있으므로(docs/tickets.md) 활성/비활성은 ticket.account_id 유무만으로 정해지는
 * 순수 파생값이라 SSR 테스트로 고정할 수 있다 — 보관된 티켓도 Tickets 페이지가 id 로
 * 열어 준다. 실제 navigate() 호출(다른 account 로도 이동 가능해야 함 — 티켓 28258c75
 * 의 URL 기반 account 전환과 동일 계약)은 useNavigate 를 쓰는 컨테이너가 담당한다.
 */

export type TicketArtifactState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'loaded'; ticket: any };

function Chip({ children, tone = 'default' }: { children: React.ReactNode; tone?: 'default' | 'accent' | 'danger' | 'muted' }) {
  useLocale();
  const palette: Record<string, { bg: string; fg: string }> = {
    default: { bg: tokens.colors.surfaceCard, fg: tokens.colors.textSecondary },
    accent: { bg: tokens.overlays.accentSoft, fg: tokens.colors.accentSubtle },
    danger: { bg: `${alpha(tokens.colors.danger, 0x1a)}`, fg: tokens.colors.danger },
    muted: { bg: `${alpha(tokens.colors.border, 0x60)}`, fg: tokens.colors.textMuted },
  };
  const c = palette[tone] || palette.default;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '1px 8px',
        fontSize: 12,
        fontWeight: 600,
        color: c.fg,
        background: c.bg,
        border: `1px solid ${tokens.colors.border}`,
        borderRadius: tokens.radii.sm,
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </span>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  useLocale();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: '0.05em',
          textTransform: 'uppercase',
          color: tokens.colors.textMuted,
        }}
      >
        {title}
      </div>
      {children}
    </div>
  );
}

const PRIORITY_TONE: Record<string, 'danger' | 'accent' | 'muted'> = {
  critical: 'danger',
  high: 'danger',
  medium: 'accent',
  low: 'muted',
};

/**
 * 순수 표현 컴포넌트 — 부수효과 없음. 상태는 전부 props 로 받는다.
 * disconnected 는 SSE 단절 시 로드 뷰 상단에 "실시간 갱신 일시중단" 배너를 띄운다
 * (컨테이너가 useBoardStream().isConnected 를 주입). onRetry 는 오류 상태에서
 * 재시도 버튼을 노출한다. hostNames 는 담당자 spec 을 `<Host>/<label>` 로 그리는 데 쓴다.
 */
export function TicketArtifactView({
  state,
  disconnected,
  onRetry,
  onOpen,
  hostNames,
}: {
  state: TicketArtifactState;
  disconnected?: boolean;
  onRetry?: () => void;
  onOpen?: () => void;
  hostNames?: Record<string, string>;
}) {
  useLocale();
  if (state.status === 'loading') {
    return (
      <div style={{ padding: tokens.spacing.lg, color: tokens.colors.textSecondary, fontSize: tokens.typography.fontSizeMd }}>
        {translate('티켓을 불러오는 중…')}</div>
    );
  }

  if (state.status === 'error') {
    // 공통 오류 표현(F2-3). title 은 티켓 문맥으로 좁혀 회귀 계약(role=alert +
    // "불러오지 못했습니다" + 원문 message) 을 유지한다.
    return <ErrorState title={translate('티켓을 불러오지 못했습니다')} message={state.message} onRetry={onRetry} />;
  }

  const t = state.ticket || {};
  const tags: string[] = Array.isArray(t.tags) ? t.tags : [];
  const children: any[] = Array.isArray(t.children) ? t.children : [];
  const comments: any[] = Array.isArray(t.comments) ? t.comments : [];
  // The server resolves `<Host>/<label>` (assignee_name); fall back to the
  // client formatter (host catalog) for older payloads.
  const assignee = (t.assignee ? t.assignee_name : '') || assigneeDisplayName(t.assignee, hostNames);
  const projectName: string = t.project?.name || '';
  // 시스템 코멘트는 노이즈라 상세 요약에선 걸러 최근 사람/에이전트 발화만 몇 개 보여준다.
  const visibleComments = comments.filter((c) => c?.author_type !== 'system').slice(-4);

  // "티켓 열기" 활성/비활성 — 티켓의 account 를 모르면(구 응답·고아 행) 주소를 만들 수
  // 없으므로 비활성 + 안내 문구로 대체한다(완료기준 #4).
  const canOpen = canOpenTicket(t);
  const openHint = canOpen ? undefined : translate('이 티켓이 속한 티켓을 찾을 수 없습니다.');

  return (
    <div style={{ padding: tokens.spacing.lg, display: 'flex', flexDirection: 'column', gap: tokens.spacing.lg }}>
      {disconnected && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 10px',
            fontSize: tokens.typography.fontSizeXs,
            color: tokens.colors.warningLight,
            background: `${alpha(tokens.colors.warning, 0x1a)}`,
            border: `1px solid ${alpha(tokens.colors.warning, 0x40)}`,
            borderRadius: tokens.radii.sm,
          }}
        >
          <span aria-hidden="true">●</span>
          {translate('연결이 끊겨 실시간 갱신이 일시중단됐습니다. 재연결되면 자동으로 최신 내용을 불러옵니다.')}</div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <h2
          style={{
            margin: 0,
            fontSize: tokens.typography.fontSizeXl,
            fontWeight: 700,
            color: tokens.colors.textPrimary,
            lineHeight: tokens.typography.lineHeightHeading,
          }}
        >
          {t.title || translate('(제목 없음)')}
        </h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {t.priority && <Chip tone={PRIORITY_TONE[String(t.priority)] || 'default'}>{String(t.priority)}</Chip>}
          {t.status && <Chip tone="muted">{ticketStatusLabel(String(t.status))}</Chip>}
          {t.archived_at && <Chip tone="muted">{translate('보관됨')}</Chip>}
          {projectName && <Chip>{projectName}</Chip>}
          {tags.map((tag) => (
            <Chip key={tag} tone="accent">#{tag}</Chip>
          ))}
        </div>
      </div>

      {onOpen && (
        // disabled 네이티브 버튼은 브라우저에 따라 title 호버 툴팁이 안 뜨는 경우가
        // 있어(포인터 이벤트가 아예 안 걸림), 안내 문구는 감싸는 span 에도 올려 마우스
        // 사용자에게 항상 뜨게 한다. 스크린리더 경로는 버튼 자체의 aria-label 이 맡는다.
        <span title={!canOpen ? openHint : undefined} style={{ alignSelf: 'flex-start' }}>
          <button
            type="button"
            onClick={canOpen ? onOpen : undefined}
            disabled={!canOpen}
            aria-label={openHint ? translate('티켓 열기 — {0}', { 0: openHint }) : translate('티켓 열기')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '5px 12px',
              fontSize: tokens.typography.fontSizeMd,
              fontWeight: 600,
              fontFamily: 'inherit',
              color: canOpen ? tokens.colors.accentSubtle : tokens.colors.textMuted,
              background: canOpen ? tokens.overlays.accentSoft : tokens.colors.surfaceCard,
              border: `1px solid ${canOpen ? tokens.colors.accent : tokens.colors.border}`,
              borderRadius: tokens.radii.md,
              cursor: canOpen ? 'pointer' : 'not-allowed',
            }}
          >
            <span aria-hidden="true">↗</span>
            {translate('티켓 열기')}</button>
        </span>
      )}

      <Section title={translate('담당')}>
        <div style={{ fontSize: 13, color: tokens.colors.textSecondary }}>
          <span style={{ color: tokens.colors.textMuted }}>{translate('담당자')} </span>
          {assignee || translate('미지정 — 디스패치되지 않음')}
        </div>
      </Section>

      {t.description && (
        <Section title={translate('설명')}>
          <div
            style={{
              fontSize: 14,
              color: tokens.colors.textPrimary,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {renderMarkdown(String(t.description))}
          </div>
        </Section>
      )}

      {children.length > 0 && (
        <Section title={translate('하위 작업 ({0})', { 0: children.length })}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {children.map((c) => (
              <div
                key={c.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 13,
                  color: tokens.colors.textSecondary,
                }}
              >
                <Chip tone={c.status === 'done' ? 'muted' : 'accent'}>{ticketStatusLabel(c.status || 'todo')}</Chip>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</span>
              </div>
            ))}
          </div>
        </Section>
      )}

      {visibleComments.length > 0 && (
        <Section title={translate('최근 코멘트')}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {visibleComments.map((c) => (
              <div key={c.id} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: tokens.colors.textPrimary }}>{c.author || translate('알 수 없음')}</div>
                <div style={{ fontSize: 13, color: tokens.colors.textSecondary, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {renderMarkdown(String(c.content || ''))}
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}

/**
 * 컨테이너 — ticketId 로 상세를 fetch 하고 상태별 뷰를 렌더.
 *
 * 종합 상태 설계(F2-3): (1) SSE `board_update` 를 구독해 열린 티켓이 대상이면
 * 조용히 재조회하고(이미 로드된 상세는 로딩 표시로 깜빡이지 않게 재조회 실패만
 * 무시), (2) 스트림 단절 시 로드 뷰 상단에 배너를 노출하며(재연결 시 board_update
 * 로 자동 최신화), (3) 오류 상태에 재시도 버튼을 배선한다. ticketId 가 바뀌면
 * (다중 태스크 전환) 즉시 로딩으로 초기화해 이전 티켓 내용이 남지 않게 한다.
 */
export default function TicketArtifact({ ticketId }: { ticketId: string }) {
  useLocale();
  const [state, setState] = useState<TicketArtifactState>({ status: 'loading' });
  const { isConnected } = useBoardStream();
  const navigate = useNavigate();
  const closeArtifact = useCloseArtifactPanel();
  const hostNames = useHostNames();

  // showLoading=false 는 이미 로드된 상세의 백그라운드 재조회용 — 성공 시에만
  // 교체하고 실패는 무시해 실시간 갱신이 화면을 깜빡이거나 오류로 덮지 않게 한다.
  const load = useCallback(
    (showLoading: boolean): (() => void) => {
      let cancelled = false;
      if (showLoading) setState({ status: 'loading' });
      api
        .getTicket(ticketId)
        .then((ticket) => {
          if (!cancelled) setState({ status: 'loaded', ticket });
        })
        .catch((err: any) => {
          if (cancelled) return;
          if (showLoading) setState({ status: 'error', message: err?.message || translate('네트워크 오류') });
        });
      return () => {
        cancelled = true;
      };
    },
    [ticketId],
  );

  // ticketId 전환(다중 태스크 스위치) → 로딩으로 초기화 후 재조회.
  useEffect(() => load(true), [load]);

  // 실시간 — 열린 티켓이 board_update 의 대상이면 조용히 재조회.
  useBoardStreamEvent(
    'board_update',
    useCallback(
      (data: any) => {
        if (!data || data.ticket_id !== ticketId) return;
        load(false);
      },
      [ticketId, load],
    ),
  );

  const retry = useCallback(() => load(true), [load]);

  // 다른 account 의 티켓이어도 URL 에 명시적 accountId 를 실어 이동한다 —
  // AppLayout 의 URL→state 동기화 effect(티켓 28258c75)가 currentAccountId·
  // X-Account-Id 헤더를 그 즉시 맞춰준다. `?ticket=` 쿼리는 Tickets 페이지가
  // 소비하는 딥링크 계약(MentionInboxBadge·알림과 동일, utils/ticketPath)이다.
  // 이동 후 패널을 접는다 — 목적지(Tickets 페이지에서 열린 그 티켓)가 이 아티팩트를
  // 대체하므로 열린 채로 두면 방금 떠나온 내용이 본문을 덮고 남는다.
  const openTicket = useCallback(() => {
    if (state.status !== 'loaded') return;
    const t = state.ticket || {};
    if (!canOpenTicket(t)) return;
    navigate(ticketPath(t.account_id, t.id));
    closeArtifact();
  }, [state, navigate, closeArtifact]);

  return (
    <TicketArtifactView
      state={state}
      disconnected={!isConnected}
      onRetry={retry}
      onOpen={openTicket}
      hostNames={hostNames}
    />
  );
}
