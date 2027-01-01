import { request } from '../api';
import type { AutoAgent, AutoAgentInput, AutoManualResult, AutoOverview, AutoProject, AutoProjectDetail, AutoRun, AutoRunKind, AutoSettings } from './types';

/** 자동 실행의 REST(docs/auto-runs.md). 프로젝트마다 켜고 끄는 옵션은 `api.updateProject` 다. 테스트가 바꿔 끼울 수 있게 한 객체에 둔다. */
const BASE = '/auto-runs';
const id = (value: string) => encodeURIComponent(value);
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const autoRunsApi = {
  overview: () => request<AutoOverview>(BASE),
  saveSettings: (patch: Partial<Omit<AutoSettings, 'paused_at'>>) => request<AutoOverview>(`${BASE}/settings`, json('PATCH', patch)),
  /** 모든 호스트를 지금 확인하게 한다 — 끝나기를 기다리지 않는다. */
  check: () => request<{ checking: boolean }>(`${BASE}/check`, json('POST')),
  stopAll: () => request<{ runs: AutoRun[] }>(`${BASE}/stop-all`, json('POST')),
  createAgent: (input: AutoAgentInput) => request<AutoAgent>(`${BASE}/agents`, json('POST', input)),
  updateAgent: (agentId: string, input: AutoAgentInput) => request<AutoAgent>(`${BASE}/agents/${id(agentId)}`, json('PATCH', input)),
  deleteAgent: (agentId: string) => request<{ ok: boolean }>(`${BASE}/agents/${id(agentId)}`, json('DELETE')),
  /** 쉬고 있는 에이전트를 지금 다시 쓴다. */
  wakeAgent: (agentId: string) => request<AutoAgent>(`${BASE}/agents/${id(agentId)}/wake`, json('POST')),
  history: ({ projectId, limit, before }: { projectId?: string; limit?: number; before?: string } = {}) => {
    const query = new URLSearchParams();
    if (projectId) query.set('project_id', projectId);
    if (limit) query.set('limit', String(limit));
    if (before) query.set('before', before);
    return request<{ runs: AutoRun[]; next_before: string | null }>(`${BASE}/runs${query.size ? `?${query}` : ''}`);
  },
  stopRun: (runId: string) => request<AutoRun>(`${BASE}/runs/${id(runId)}/stop`, json('POST')),
  project: (projectId: string) => request<AutoProjectDetail>(`${BASE}/projects/${id(projectId)}`),
  /** 이 프로젝트를 번갈아 맡을 에이전트나 Agent 템플릿의 id. null = 공통 에이전트. */
  saveProjectAgents: (projectId: string, agents: string[] | null) => request<AutoProject>(`${BASE}/projects/${id(projectId)}/agents`, json('PUT', { agents })),
  runNow: (projectId: string, kind: AutoRunKind) => request<AutoManualResult>(`${BASE}/projects/${id(projectId)}/run`, json('POST', { kind })),
};
