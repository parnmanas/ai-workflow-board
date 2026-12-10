import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useBoardStreamEvent } from '../contexts/BoardStreamContext';
import type { OrchestrationCounts, OrchestrationMissionStatus, OrchestrationUpdateEvent } from '../types';
import { MISSIONS_CHANGED_EVENT, TEAMS_CHANGED_EVENT } from '../components/workNavigation';
import { isRetryableListError, listRetryDelayMs } from '../utils/retainedList';

/**
 * 사이드바 WORK 섹션이 서브메뉴로 펼치는 Teams/Missions 목록 (티켓 03ca8b5b).
 *
 * Boards 는 이미 AppLayout 이 받아 Sidebar 에 prop 으로 넘겨주지만, 이 두 목록은
 * SSE(`orchestration_update`)로 갱신돼야 해서 여기서 직접 가져온다 — AppLayout 은
 * BoardStreamProvider 를 *렌더하는* 쪽이라 그 훅을 쓸 수 없고, Sidebar 는 provider
 * 안쪽이라 쓸 수 있다.
 */

/** 내비게이션이지 목록 화면이 아니므로 가져오는 미션 수에 상한을 둔다. */
export const WORK_NAV_MISSION_LIMIT = 50;

export interface WorkNavTeam {
  id: string;
  name: string;
}

export interface WorkNavMission {
  id: string;
  title: string;
  account_id?: string;
  /**
   * 사이드바 행의 진행 점(ActivityDot)이 읽는 값. 목록을 부를 때 받고, 이후
   * `orchestration_update` 프레임이 제자리에서 갱신한다 — 돌고 있는 미션이 왼쪽
   * 프레임에서 그렇게 보여야 한다는 것이 이 필드가 있는 이유다.
   */
  status: OrchestrationMissionStatus;
  /**
   * 사람이 답해야 하는 수 — 실행 승인 요청(`awaitingApproval`)과 확인 게이트(`awaitingUser`).
   * 있으면 사이드바 점이 미션 상태 대신 "답을 기다린다" 를 말한다(세션의 승인 대기와 같은 tone).
   */
  counts?: { awaitingUser: number; awaitingApproval: number };
}

export interface WorkNavLists {
  teams: WorkNavTeam[];
  missions: WorkNavMission[];
  teamsLoading: boolean;
  missionsLoading: boolean;
}

function attentionCounts(counts: OrchestrationCounts | null | undefined): WorkNavMission['counts'] {
  return { awaitingUser: counts?.awaitingUser ?? 0, awaitingApproval: counts?.awaitingApproval ?? 0 };
}

export function useWorkNavLists(accountId: string | null): WorkNavLists {
  const [teams, setTeams] = useState<WorkNavTeam[]>([]);
  const [missions, setMissions] = useState<WorkNavMission[]>([]);
  // SSE 핸들러가 "이미 아는 미션인가"를 **동기적으로** 판정해야 한다. setMissions
  // updater 안에서 판정하면 React 가 그 함수를 렌더 시점까지 미루므로 판정 결과를
  // 핸들러 본문에서 읽을 수 없다(항상 미지 취급 → 매 프레임 재조회).
  const missionsRef = useRef<WorkNavMission[]>([]);
  missionsRef.current = missions;
  const [teamsLoading, setTeamsLoading] = useState(false);
  const [missionsLoading, setMissionsLoading] = useState(false);

  // 요청 세대를 세어 늦게 도착한 이전 응답이 최신 목록을 덮어쓰지 않게 한다.
  const generationRef = useRef(0);

  // 실패를 "팀/미션 없음" 으로 바꾸지 않는다 — 서버 재시작 중 한 번 실패하면 서브메뉴가 빈 채로 남았다.
  // 실패하면 마지막으로 받은 목록을 두고 잠시 뒤 다시 묻는다(src/utils/retainedList.ts 와 같은 간격).
  const retryRef = useRef<Record<'teams' | 'missions', { timer: ReturnType<typeof setTimeout> | null; attempts: number }>>({
    teams: { timer: null, attempts: 0 },
    missions: { timer: null, attempts: 0 },
  });
  const cancelRetries = useCallback((resetAttempts: boolean) => {
    for (const retry of Object.values(retryRef.current)) {
      if (retry.timer !== null) clearTimeout(retry.timer);
      retry.timer = null;
      if (resetAttempts) retry.attempts = 0;
    }
  }, []);
  const retryLater = useCallback((key: 'teams' | 'missions', err: unknown, again: () => void) => {
    const retry = retryRef.current[key];
    const delay = isRetryableListError(err) ? listRetryDelayMs(retry.attempts) : null;
    if (delay === null) return;
    retry.attempts += 1;
    retry.timer = setTimeout(() => { retry.timer = null; again(); }, delay);
  }, []);
  const settle = useCallback((key: 'teams' | 'missions') => {
    const retry = retryRef.current[key];
    if (retry.timer !== null) clearTimeout(retry.timer);
    retry.timer = null;
  }, []);

  const fetchTeams = useCallback(async (accountId: string, generation: number): Promise<void> => {
    settle('teams');
    setTeamsLoading(true);
    try {
      const list = await api.listOrchestrationTeams(accountId);
      if (generationRef.current !== generation) return;
      setTeams(list.map((team) => ({ id: team.id, name: team.name })));
      retryRef.current.teams.attempts = 0;
    } catch (err) {
      if (generationRef.current !== generation) return;
      retryLater('teams', err, () => { if (generationRef.current === generation) void fetchTeams(accountId, generation); });
    } finally {
      if (generationRef.current === generation) setTeamsLoading(false);
    }
  }, [settle, retryLater]);

  const fetchMissions = useCallback(async (accountId: string, generation: number): Promise<void> => {
    settle('missions');
    setMissionsLoading(true);
    try {
      const list = await api.listOrchestrationMissions(accountId, { limit: WORK_NAV_MISSION_LIMIT });
      if (generationRef.current !== generation) return;
      setMissions(list.map((mission) => ({
        id: mission.id,
        title: mission.title,
        status: mission.status,
        account_id: mission.account_id,
        counts: attentionCounts(mission.counts),
      })));
      retryRef.current.missions.attempts = 0;
    } catch (err) {
      if (generationRef.current !== generation) return;
      retryLater('missions', err, () => { if (generationRef.current === generation) void fetchMissions(accountId, generation); });
    } finally {
      if (generationRef.current === generation) setMissionsLoading(false);
    }
  }, [settle, retryLater]);

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    cancelRetries(true);
    // 다른 계정의 목록을 남겨 두지 않는다 — 첫 요청이 실패해도 이전 계정의 팀·미션이 보이면 안 된다.
    setTeams([]);
    setMissions([]);
    if (!accountId) {
      setTeamsLoading(false);
      setMissionsLoading(false);
      return;
    }
    void fetchTeams(accountId, generation);
    void fetchMissions(accountId, generation);
  }, [accountId, fetchTeams, fetchMissions, cancelRetries]);

  useEffect(() => () => cancelRetries(true), [cancelRetries]);

  // 페이지에서 팀/미션을 만들거나 지우면 곧바로 서브메뉴에 반영한다.
  useEffect(() => {
    if (!accountId) return;
    const reloadTeams = () => void fetchTeams(accountId, generationRef.current);
    const reloadMissions = () => void fetchMissions(accountId, generationRef.current);
    window.addEventListener(TEAMS_CHANGED_EVENT, reloadTeams);
    window.addEventListener(MISSIONS_CHANGED_EVENT, reloadMissions);
    return () => {
      window.removeEventListener(TEAMS_CHANGED_EVENT, reloadTeams);
      window.removeEventListener(MISSIONS_CHANGED_EVENT, reloadMissions);
    };
  }, [accountId, fetchTeams, fetchMissions]);

  // 에이전트가 만든 미션도 새로고침 없이 나타나야 한다. 프레임이 title 을 실어
  // 오므로 이미 아는 미션은 제자리에서 이름만 고치고(바쁜 미션이 step 전이마다
  // 프레임을 쏘는데 그때마다 목록을 다시 받으면 낭비), 모르는 미션일 때만 재조회한다.
  useBoardStreamEvent('orchestration_update', (data: OrchestrationUpdateEvent) => {
    if (!accountId || !data) return;
    const known = missionsRef.current.find((mission) => mission.id === data.mission_id);
    if (known?.account_id && data.account_id && known.account_id !== data.account_id) return;
    // 삭제된 미션은 즉시 빼야 한다 — 남겨두면 없는 상세 화면으로 보내는 유령
    // 항목이 된다. 삭제는 REST 로만 일어나므로 이 프레임이 유일한 신호다.
    if (data.deleted) {
      setMissions((prev) => prev.filter((mission) => mission.id !== data.mission_id));
      return;
    }
    if (!missionsRef.current.some((mission) => mission.id === data.mission_id)) {
      void fetchMissions(accountId, generationRef.current);
      return;
    }
    setMissions((prev) => {
      const idx = prev.findIndex((mission) => mission.id === data.mission_id);
      if (idx === -1) return prev;
      const counts = data.counts ? attentionCounts(data.counts) : prev[idx].counts;
      if (
        prev[idx].title === data.title
        && prev[idx].status === data.status
        && prev[idx].counts?.awaitingUser === counts?.awaitingUser
        && prev[idx].counts?.awaitingApproval === counts?.awaitingApproval
      ) return prev;
      const next = [...prev];
      next[idx] = { ...next[idx], title: data.title, status: data.status, counts };
      return next;
    });
  });

  return { teams, missions, teamsLoading, missionsLoading };
}
