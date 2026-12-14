import { apiErrorMessage, type ApiError } from '../api';
import { getApiBase } from '../serverConfig';
import type {
  ReportAgentChoices, ReportConversationMessage, ReportConversationView, ReportDetail, ReportReadingPosition, ReportShare,
  ReportShareCandidate, ReportSummary, ReportTopic, ReportTopicInput,
} from './types';

/**
 * Reports REST client (docs/reports.md). What a user may read or change is decided by the server from
 * topic ownership and shares; X-Account-Id only picks the Account a new topic (and its agent) belongs to.
 * Methods live on one object so tests can replace them, like `api`.
 */
function headers(accountId: string | null): Record<string, string> {
  const result: Record<string, string> = { 'Content-Type': 'application/json' };
  if (accountId) result['X-Account-Id'] = accountId;
  try {
    const token = localStorage.getItem('auth_token');
    if (token) result.Authorization = `Bearer ${token}`;
  } catch { /* storage unavailable */ }
  return result;
}

async function call<T>(accountId: string | null, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${getApiBase()}/reports${path}`, { ...init, headers: headers(accountId) });
  if (!res.ok) {
    if (res.status === 401) {
      try { localStorage.removeItem('auth_token'); } catch { /* ignore */ }
      window.dispatchEvent(new Event('auth-expired'));
    }
    const body = await res.json().catch(() => null);
    const error = new Error(apiErrorMessage(res.status, body ?? {}).slice(0, 400)) as ApiError;
    error.status = res.status;
    if (typeof body?.code === 'string') error.code = body.code;
    error.body = body;
    throw error;
  }
  return res.json() as Promise<T>;
}

const id = (value: string) => encodeURIComponent(value);
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const reportsApi = {
  listTopics: (accountId: string | null) =>
    call<{ topics: ReportTopic[] }>(accountId, '/topics').then((r) => r.topics),
  getTopic: (accountId: string | null, topicId: string) => call<ReportTopic>(accountId, `/topics/${id(topicId)}`),
  createTopic: (accountId: string | null, input: ReportTopicInput) => call<ReportTopic>(accountId, '/topics', json('POST', input)),
  updateTopic: (accountId: string | null, topicId: string, input: ReportTopicInput) =>
    call<ReportTopic>(accountId, `/topics/${id(topicId)}`, json('PATCH', input)),
  deleteTopic: (accountId: string | null, topicId: string) =>
    call<{ id: string; deleted: boolean }>(accountId, `/topics/${id(topicId)}`, json('DELETE')),
  agentChoices: (accountId: string | null, topicId: string) =>
    call<ReportAgentChoices>(accountId, `/topics/${id(topicId)}/agent-choices`),
  runNow: (accountId: string | null, topicId: string) =>
    call<ReportSummary>(accountId, `/topics/${id(topicId)}/run`, json('POST')),
  stopReport: (accountId: string | null, topicId: string, reportId: string) =>
    call<ReportSummary & { stop_confirmed: boolean }>(accountId, `/topics/${id(topicId)}/reports/${id(reportId)}/stop`, json('POST')),
  listReports: (accountId: string | null, topicId: string, options: { limit?: number; before?: string } = {}) => {
    const qs = new URLSearchParams();
    if (options.limit) qs.set('limit', String(options.limit));
    if (options.before) qs.set('before', options.before);
    const query = qs.toString();
    return call<{ reports: ReportSummary[]; has_more: boolean }>(accountId, `/topics/${id(topicId)}/reports${query ? `?${query}` : ''}`);
  },
  getReport: (accountId: string | null, topicId: string, reportId: string) =>
    call<ReportDetail>(accountId, `/topics/${id(topicId)}/reports/${id(reportId)}`),
  getConversation: (accountId: string | null, topicId: string, reportId: string) =>
    call<ReportConversationView>(accountId, `/topics/${id(topicId)}/reports/${id(reportId)}/conversation`),
  askReport: (
    accountId: string | null, topicId: string, reportId: string,
    input: { text: string; reading?: ReportReadingPosition | null; agent_runtime?: Record<string, any> },
  ) => call<{ conversation: NonNullable<ReportConversationView['conversation']>; message: ReportConversationMessage }>(
    accountId, `/topics/${id(topicId)}/reports/${id(reportId)}/conversation/messages`, json('POST', input),
  ),
  deleteConversation: (accountId: string | null, topicId: string, reportId: string) =>
    call<{ deleted: boolean }>(accountId, `/topics/${id(topicId)}/reports/${id(reportId)}/conversation`, json('DELETE')),
  listShares: (accountId: string | null, topicId: string) =>
    call<{ shares: ReportShare[] }>(accountId, `/topics/${id(topicId)}/shares`).then((r) => r.shares),
  setShare: (accountId: string | null, topicId: string, userId: string, permission: 'view' | 'edit') =>
    call<{ shares: ReportShare[] }>(accountId, `/topics/${id(topicId)}/shares/${id(userId)}`, json('PUT', { permission })).then((r) => r.shares),
  removeShare: (accountId: string | null, topicId: string, userId: string) =>
    call<{ shares: ReportShare[] }>(accountId, `/topics/${id(topicId)}/shares/${id(userId)}`, json('DELETE')).then((r) => r.shares),
  shareCandidates: (accountId: string | null) =>
    call<{ users: ReportShareCandidate[] }>(accountId, '/share-candidates').then((r) => r.users),
};
