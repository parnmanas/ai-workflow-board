import { t as translate } from '../i18n/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useBoardStream, useBoardStreamEvent } from '../contexts/BoardStreamContext';
import type { AgentSessionHost } from '../types';
import { isRetryableListError, listRetryDelayMs } from '../utils/retainedList';

/**
 * 사이드바 Sessions 섹션이 펴는 (Runtime Host × CLI) 목록 (Agent Session, CLI 직접 세션).
 * 세션 자체는 장비에 있으므로 여기서는 호스트만 가져온다. 매니저가 붙거나 떨어지면
 * `agent_instance_update` SSE 로 재조회한다(useWorkNavLists 와 같은 세대 카운터 규약).
 */

export const AGENT_SESSIONS_CHANGED_EVENT = 'awb:agent-sessions-changed';

export interface AgentSessionsNav {
  hosts: AgentSessionHost[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}

export function useAgentSessionsNav(accountId: string | null): AgentSessionsNav {
  const [hosts, setHosts] = useState<AgentSessionHost[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  // 실패한 뒤의 재시도(src/utils/retainedList.ts 와 같은 간격). 새 계기(성공·계정 전환)가 횟수를 새로 센다.
  const retryRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; attempts: number }>({ timer: null, attempts: 0 });
  const cancelRetry = useCallback(() => {
    if (retryRef.current.timer !== null) clearTimeout(retryRef.current.timer);
    retryRef.current.timer = null;
  }, []);

  // 실패를 "호스트 없음" 으로 바꾸지 않는다 — 서버 재시작 중 한 번 실패하면 Sessions 의 호스트가 모두 사라진 채
  // 남았다. 실패하면 마지막으로 받은 목록을 두고 잠시 뒤 다시 묻는다.
  const fetchHosts = useCallback(async (accountId: string, generation: number) => {
    cancelRetry();
    setLoading(true);
    try {
      const list = await api.listAgentSessionHosts(accountId);
      if (generationRef.current !== generation) return;
      setHosts(Array.isArray(list) ? list : []);
      setError(null);
      retryRef.current.attempts = 0;
    } catch (err: any) {
      if (generationRef.current !== generation) return;
      setError(err?.message || translate('Failed to load Runtime Hosts'));
      const delay = isRetryableListError(err) ? listRetryDelayMs(retryRef.current.attempts) : null;
      if (delay !== null) {
        retryRef.current.attempts += 1;
        retryRef.current.timer = setTimeout(() => {
          retryRef.current.timer = null;
          if (generationRef.current === generation) void fetchHosts(accountId, generation);
        }, delay);
      }
    } finally {
      if (generationRef.current === generation) setLoading(false);
    }
  }, [cancelRetry]);

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    cancelRetry();
    retryRef.current.attempts = 0;
    // 다른 계정의 호스트를 남겨 두지 않는다 — 첫 요청이 실패해도 이전 계정의 목록이 보이면 안 된다.
    setHosts([]);
    if (!accountId) {
      setLoading(false);
      return;
    }
    void fetchHosts(accountId, generation);
  }, [accountId, fetchHosts, cancelRetry]);

  useEffect(() => cancelRetry, [cancelRetry]);

  useEffect(() => {
    if (!accountId) return;
    const reload = () => void fetchHosts(accountId, generationRef.current);
    window.addEventListener(AGENT_SESSIONS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(AGENT_SESSIONS_CHANGED_EVENT, reload);
  }, [accountId, fetchHosts]);

  useBoardStreamEvent('agent_instance_update', (data: any) => {
    if (!accountId) return;
    const instance = data?.instance;
    if (instance?.account_id && instance.account_id !== accountId) return;
    if (instance?.mode && instance.mode !== 'manager') return;
    const known = hostsRef.current.find((host) => host.manager_id === instance?.agent_id);
    if (data?.action === 'updated' && known && known.instance_id === instance.instance_id
      && known.hostname === instance.hostname && known.plugin_version === instance.plugin_version
      && Array.isArray(instance.acp_session_clis)
      && JSON.stringify(known.clis) === JSON.stringify(instance.acp_session_clis)) {
      // Ordinary presence carries everything that changed. No REST round trip.
      setHosts((prev) => prev.map((host) => host.manager_id === known.manager_id
        ? { ...host, last_seen_at: instance.last_seen_at ?? host.last_seen_at } : host));
      return;
    }
    void fetchHosts(accountId, generationRef.current);
  });

  // 이 브라우저의 SSE 가 다시 붙으면(대개 서버 재시작) 그 사이의 매니저 등록 이벤트를 놓쳤다 — 다시 받는다.
  // 첫 연결은 위의 마운트 로드가 이미 했다.
  const { isConnected } = useBoardStream();
  const streamStateRef = useRef({ was: false, ever: false });
  useEffect(() => {
    const st = streamStateRef.current;
    const reconnected = isConnected && !st.was && st.ever;
    st.was = isConnected;
    if (isConnected) st.ever = true;
    if (reconnected && accountId) void fetchHosts(accountId, generationRef.current);
  }, [isConnected, accountId, fetchHosts]);

  const reload = useCallback(() => {
    if (accountId) void fetchHosts(accountId, generationRef.current);
  }, [accountId, fetchHosts]);

  return { hosts, loading, error, reload };
}
