import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useCallback,
  useState,
} from 'react';
import { addressWithLogin } from '../loginCookie';
import { getServerBaseUrl } from '../serverConfig';

/**
 * BoardStreamContext — AppLayout-level single EventSource lifecycle.
 *
 * Phase 1 D-10 architectural intent: SSE-subscribing components must stay
 * mounted across route changes so that navigating Board → Stub → Board does
 * NOT close and reopen the `/api/events/stream` connection.
 *
 * Because React Router's <Outlet /> unmounts the active route element on
 * navigation, we cannot own the EventSource inside a sibling route component
 * (Board). The only correct place is the persistent shell — AppLayout — or a
 * Provider mounted above <Outlet />. This file owns that single authoritative
 * subscription. Any component that needs SSE events calls
 * useBoardStream() / useBoardStreamEvent() and receives them via an
 * internal subscriber map — no new EventSource is ever created downstream.
 *
 * Design notes:
 * - Opens ONE stream without a per-entity filter (app-level subscription), so
 *   account switches do NOT require reconnecting the EventSource.
 *   Consumers filter by `data.account_id` / `data.ticket_id` client-side.
 *   (`board_update` keeps its name — it is the ticket-change event.)
 * - Uses EventTarget as an internal pub/sub to broadcast received events to
 *   all hook subscribers without re-rendering the provider itself.
 * - Auto-reconnect with 5s backoff mirrors the previous useBoard() behavior.
 */

type StreamNamedEventType =
  | 'board_update' | 'agent_typing' | 'agent_trigger'
  | 'chat_message' | 'agent_status'
  | 'chat_room_message' | 'chat_room_update' | 'chat_room_typing'  // Phase 7
  | 'chat_room_session_status'  // ticket e18be8ff — keep-alive / background-task badge
  | 'server_meta'   // Phase 8 — protocol version handshake (CHAT-20)
  | 'user_mention'  // Mention feature — sidebar unread badge sync
  | 'comment_typing'   // Phase-9 typed comments — "user is composing" indicator
  | 'ticket_presence'  // Tier-1 E — viewer set for a ticket (panel-open indicator)
  | 'subagent_registered' | 'subagent_log' | 'subagent_ended'  // v0.32 subagent monitor
  | 'agent_instance_update'  // Phase 3 Agent Manager dashboard
  | 'orchestration_update'  // 오케스트레이션 — Mission/Step 진행 라이브 갱신
  | 'ticket_reads_cleared'  // 티켓 628f4b39 — 티켓 코멘트 "모두 읽음" 다른 탭/기기 동기화
  | 'cli_login_progress'  // 티켓 b2e79108 — CLI 자동 로그인(device-auth) 진행 상태
  | 'ontology_graph_progress'  // 티켓 964014f5 — Ontology Graph 증분 갱신 진행 + graph_status
  | 'agent_session_update'   // Agent Session(CLI 직접 세션) — 세션 레코드 변경(소유자만)
  | 'agent_session_event'    // Agent Session — 트랜스크립트 이벤트 1건(소유자만)
  | 'terminal_update'        // Terminal(Runtime Host 셸) — 라이브 터미널 상태 변경(driver 만)
  | 'terminal_output'        // Terminal — PTY 출력 청크(driver 만)
  | 'voice_announcement'     // Voice — 일이 끝났다는 음성 알림 한 줄(받는 사용자만)
  | 'agent_session_proposal' // Voice — operator 의 작업 제안이 생기거나 정해졌다(승인할 사용자만)
  | 'business_mail_update'  // Private mail receipt / reply changes, owner only.
  | 'vault_handoff'          // A login program asks its owner to finish a sign-in, or that request closed (owner only).
  | 'vault_otp_proposal'     // An agent proposed a one-time code key for the owner to approve, or that proposal closed (owner only).
  | 'vault_payment'          // An agent asked its owner to approve a payment, or that request moved on (owner only).
  | 'marketing_update'      // Marketing — 캠페인이나 그 하위 객체가 바뀌었다(UI 전용, 화면이 REST 로 다시 읽는다)
  | 'memo_update'           // Memos — one of the user's memos was written elsewhere, or by an agent (names the memo only).
  | 'contact_update'        // Contacts — people or a connection changed; `contact_id` only when it was one person.
  | 'report_update';        // Reports — 읽을 수 있는 주제나 그 실행이 바뀌었다(사용자마다, 성공 · 실패는 알림 문구를 싣는다)

interface BoardStreamContextValue {
  /** Subscribe to a named SSE event (board_update/agent_typing/agent_trigger). */
  subscribe: (
    eventType: StreamNamedEventType,
    handler: (data: any) => void,
  ) => () => void;
  /** Current connection status — useful for diagnostics / UI hints. */
  isConnected: boolean;
}

const BoardStreamContext = createContext<BoardStreamContextValue | null>(null);

export function useBoardStream(): BoardStreamContextValue {
  useLocale();
  const ctx = useContext(BoardStreamContext);
  if (!ctx) {
    throw new Error(translate('useBoardStream must be used within <BoardStreamProvider>'));
  }
  return ctx;
}

/**
 * Convenience hook: subscribe to a single named SSE event and auto-unsubscribe
 * on unmount. The handler is stored in a ref so callers can pass inline
 * closures without reconnecting.
 */
export function useBoardStreamEvent(
  eventType: StreamNamedEventType,
  handler: (data: any) => void,
) {
  useLocale();
  const { subscribe } = useBoardStream();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const unsubscribe = subscribe(eventType, (data) => {
      handlerRef.current(data);
    });
    return unsubscribe;
  }, [eventType, subscribe]);
}

interface ProviderProps {
  children: React.ReactNode;
}

export function BoardStreamProvider({ children }: ProviderProps) {
  useLocale();
  const [isConnected, setIsConnected] = useState(false);

  // Internal pub/sub bus — using EventTarget avoids re-rendering the provider
  // whenever an event arrives (subscribers manage their own state).
  const busRef = useRef<EventTarget>(new EventTarget());

  const subscribe = useCallback(
    (eventType: StreamNamedEventType, handler: (data: any) => void) => {
      const bus = busRef.current;
      const listener = (evt: Event) => {
        const ce = evt as CustomEvent;
        handler(ce.detail);
      };
      bus.addEventListener(eventType, listener as EventListener);
      return () => {
        bus.removeEventListener(eventType, listener as EventListener);
      };
    },
    [],
  );

  // ─── The single authoritative EventSource ────────────────────────────
  useEffect(() => {
    if (!localStorage.getItem('auth_token')) return;

    // PWA 서버 설정이 있으면 그 서버의 스트림을, 없으면 기존 규칙(same-origin,
    // 로컬 dev는 :7701 직결 — Vite 프록시의 SSE 버퍼링 회피)을 쓴다.
    const customBase = getServerBaseUrl();
    const baseUrl =
      customBase ||
      (window.location.hostname === 'localhost'
        ? `${window.location.protocol}//${window.location.hostname}:7701`
        : '');
    // NOTE: no filter query param — this is a account-agnostic subscription.
    // Consumers filter board_update (ticket-change) events client-side.
    const url = `${baseUrl}/api/events/stream`;

    let eventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const dispatch = (type: StreamNamedEventType, rawData: string) => {
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        return;
      }
      busRef.current.dispatchEvent(
        new CustomEvent(type, { detail: parsed }),
      );
    };

    const connect = () => {
      if (closed) return;

      eventSource = new EventSource(addressWithLogin(url));

      eventSource.onopen = () => {
        setIsConnected(true);
      };

      eventSource.addEventListener('board_update', (event: MessageEvent) => {
        dispatch('board_update', event.data);
      });

      eventSource.addEventListener('agent_typing', (event: MessageEvent) => {
        dispatch('agent_typing', event.data);
      });

      eventSource.addEventListener('agent_trigger', (event: MessageEvent) => {
        dispatch('agent_trigger', event.data);
      });

      eventSource.addEventListener('chat_message', (event: MessageEvent) => {
        dispatch('chat_message', event.data);
      });

      eventSource.addEventListener('agent_status', (event: MessageEvent) => {
        dispatch('agent_status', event.data);
      });

      eventSource.addEventListener('chat_room_message', (event: MessageEvent) => {
        dispatch('chat_room_message', event.data);
      });

      eventSource.addEventListener('chat_room_update', (event: MessageEvent) => {
        dispatch('chat_room_update', event.data);
      });

      eventSource.addEventListener('chat_room_typing', (event: MessageEvent) => {
        dispatch('chat_room_typing', event.data);
      });

      eventSource.addEventListener('chat_room_session_status', (event: MessageEvent) => {
        dispatch('chat_room_session_status', event.data);
      });

      // Phase 8 CHAT-20: protocol version handshake — dispatch to subscribers
      eventSource.addEventListener('server_meta', (event: MessageEvent) => {
        dispatch('server_meta', event.data);
      });

      eventSource.addEventListener('user_mention', (event: MessageEvent) => {
        dispatch('user_mention', event.data);
      });

      eventSource.addEventListener('comment_typing', (event: MessageEvent) => {
        dispatch('comment_typing', event.data);
      });

      eventSource.addEventListener('ticket_presence', (event: MessageEvent) => {
        dispatch('ticket_presence', event.data);
      });

      // Runtime Host dashboard: live instance capability/health updates.
      eventSource.addEventListener('agent_instance_update', (event: MessageEvent) => {
        dispatch('agent_instance_update', event.data);
      });

      // 오케스트레이션 — Mission 목록/상세가 재조회 없이 진행 상황을 반영한다.
      // 서버는 헤드라인만 보내므로(카운트 + 마지막 이벤트) 상세 화면은 이 신호를
      // 받고 스스로 detail 을 다시 당긴다.
      eventSource.addEventListener('orchestration_update', (event: MessageEvent) => {
        dispatch('orchestration_update', event.data);
      });

      // 티켓 628f4b39 — 다른 탭/기기에서 "모두 읽음" 처리 시 이 탭의 배지도
      // 폴링 없이 즉시 수렴하도록.
      eventSource.addEventListener('ticket_reads_cleared', (event: MessageEvent) => {
        dispatch('ticket_reads_cleared', event.data);
      });

      // 티켓 b2e79108 — CLI 자동 로그인(device-auth) 진행 상태. 이 로그인을
      // 시작한 사용자에게만 오므로(서버 event-registry가 user_id로 좁힘)
      // 컴포넌트가 session_id로 한 번 더 필터링해서 쓴다.
      eventSource.addEventListener('cli_login_progress', (event: MessageEvent) => {
        dispatch('cli_login_progress', event.data);
      });

      // 티켓 964014f5 — Ontology Graph 증분 갱신 진행(edges_extracted 카운터
      // 등) + graph_status(building/ready/stale/error). 서버가 실제 델타를
      // 프레임에 담아 보내므로(scout-client.md §3.4 Pattern B) 컴포넌트가
      // 재조회 없이 카운터를 직접 증가/치환한다.
      eventSource.addEventListener('ontology_graph_progress', (event: MessageEvent) => {
        dispatch('ontology_graph_progress', event.data);
      });

      // Agent Session(CLI 직접 세션) — 서버 event-registry 가 소유자(user_id)로 좁혀
      // 보내며 flatten 되어 온다. 세션 페이지/사이드바가 session_id 로 한 번 더 거른다.
      eventSource.addEventListener('agent_session_update', (event: MessageEvent) => {
        dispatch('agent_session_update', event.data);
      });
      eventSource.addEventListener('agent_session_event', (event: MessageEvent) => {
        dispatch('agent_session_event', event.data);
      });

      // Terminal(Runtime Host 셸) — 같은 규약으로 driver 에게만 온다. 터미널 화면이
      // terminal_id 로 한 번 더 거른다.
      eventSource.addEventListener('terminal_update', (event: MessageEvent) => {
        dispatch('terminal_update', event.data);
      });
      eventSource.addEventListener('terminal_output', (event: MessageEvent) => {
        dispatch('terminal_output', event.data);
      });

      // 음성 알림(docs/voice-operator.md) — 받는 사용자에게만 온다. 소리는 실리지 않고
      // VoiceAnnouncer 가 /api/voice/announcements/:id/audio 로 받아 한 탭에서만 읽는다.
      eventSource.addEventListener('voice_announcement', (event: MessageEvent) => {
        dispatch('voice_announcement', event.data);
      });
      // operator 의 작업 제안(docs/voice-operator.md "작업 제안") — 승인할 사용자에게만 온다.
      eventSource.addEventListener('agent_session_proposal', (event: MessageEvent) => {
        dispatch('agent_session_proposal', event.data);
      });
      // Marketing(docs/marketing.md) — 캠페인 · 채널 · 게시물 · 지출 … 이 바뀌었다는 신호만 온다(내용 없음).
      // 열린 캠페인 화면이 campaign_id 로 거르고 REST 로 다시 읽는다.
      eventSource.addEventListener('business_mail_update', (event: MessageEvent) => {
        dispatch('business_mail_update', event.data);
      });
      // Password manager: an agent waits for its owner to finish a sign-in (docs/site-access-security.md).
      eventSource.addEventListener('vault_handoff', (event: MessageEvent) => {
        dispatch('vault_handoff', event.data);
      });
      // Password manager: an agent proposed a one-time code key; only the owner's approval there saves it.
      eventSource.addEventListener('vault_otp_proposal', (event: MessageEvent) => {
        dispatch('vault_otp_proposal', event.data);
      });
      // Password manager: an agent asked to pay with a saved card or account; only the owner's approval there releases it.
      eventSource.addEventListener('vault_payment', (event: MessageEvent) => {
        dispatch('vault_payment', event.data);
      });
      eventSource.addEventListener('marketing_update', (event: MessageEvent) => {
        dispatch('marketing_update', event.data);
      });
      // Reports(docs/reports.md): the Assistant menu re-reads its topics; a finished run raises a notification.
      eventSource.addEventListener('report_update', (event: MessageEvent) => {
        dispatch('report_update', event.data);
      });
      // Memos(docs/memos.md): the memo page reads again what changed on another screen or by an agent.
      eventSource.addEventListener('memo_update', (event: MessageEvent) => {
        dispatch('memo_update', event.data);
      });
      // Contacts(docs/contacts.md): an import, another screen or an agent changed people. No name or number is in it.
      eventSource.addEventListener('contact_update', (event: MessageEvent) => {
        dispatch('contact_update', event.data);
      });

      eventSource.onerror = () => {
        setIsConnected(false);
        // EventSource auto-reconnects, but if it keeps failing, back off.
        if (eventSource?.readyState === EventSource.CLOSED && !closed) {
          eventSource.close();
          reconnectTimer = setTimeout(connect, 5000);
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (eventSource) {
        eventSource.close();
      }
      setIsConnected(false);
    };
  }, []);

  return (
    <BoardStreamContext.Provider value={{ subscribe, isConnected }}>
      {children}
    </BoardStreamContext.Provider>
  );
}
