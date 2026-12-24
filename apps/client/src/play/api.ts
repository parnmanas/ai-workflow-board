import { apiErrorMessage, type ApiError } from '../api';
import { getApiBase } from '../serverConfig';
import type { PlayAnalysis } from './analysis.types';
import type { PlayAppRow, PlayOverview, PlaySessionDetail, PlaySessions } from './types';

/**
 * Play analytics REST client (docs/play-analytics.md "화면"). The list covers every account the signed-in user
 * can open; a request for one app is answered by that app's own account, so no account header is sent.
 * Methods live on one object so tests can replace them.
 */
function headers(): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    const token = localStorage.getItem('auth_token');
    if (token) result.Authorization = `Bearer ${token}`;
  } catch { /* storage unavailable */ }
  return result;
}

async function call<T>(path: string, payload?: object): Promise<T> {
  const res = await fetch(`${getApiBase()}/play/apps${path}`, {
    cache: 'no-store', headers: { ...headers(), ...(payload && { 'Content-Type': 'application/json' }) },
    ...(payload && { method: 'POST', body: JSON.stringify(payload) }),
  });
  if (res.ok) return res.json() as Promise<T>;
  if (res.status === 401) {
    try { localStorage.removeItem('auth_token'); } catch { /* ignore */ }
    window.dispatchEvent(new Event('auth-expired'));
  }
  const body = await res.json().catch(() => null);
  const error = new Error(apiErrorMessage(res.status, body ?? {}).slice(0, 400)) as ApiError;
  error.status = res.status;
  throw error;
}

export type PlayQuery = Record<string, string | undefined>;
function query(params: PlayQuery): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
  const text = search.toString();
  return text ? `?${text}` : '';
}
const id = encodeURIComponent;

export const playApi = {
  deleteInstall: (appId: string, install: string) => call<{ ok: true }>(`/${id(appId)}/installs/delete`, { install }),
  markInternal: (appId: string, install: string, internal: boolean) => call<{ ok: true }>(`/${id(appId)}/installs/internal`, { install, internal }),
  apps: () => call<PlayAppRow[]>(''),
  analysis: (appId: string, params: PlayQuery) => call<PlayAnalysis>(`/${id(appId)}/analysis${query(params)}`),
  overview: (appId: string, params: PlayQuery) => call<PlayOverview>(`/${id(appId)}/overview${query(params)}`),
  sessions: (appId: string, params: PlayQuery) => call<PlaySessions>(`/${id(appId)}/sessions${query(params)}`),
  session: (appId: string, sessionId: string) => call<PlaySessionDetail>(`/${id(appId)}/sessions/${id(sessionId)}`),
};
