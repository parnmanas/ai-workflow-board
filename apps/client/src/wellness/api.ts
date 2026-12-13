import { apiErrorMessage, type ApiError } from '../api';
import { getApiBase } from '../serverConfig';
import type { AppsResponse, IngestResult, Overview, Trends, WellnessConnection, Workout, WorkoutPage } from './types';

/**
 * Health REST client (docs/wellness.md). Every call names its Account with X-Account-Id; the server opens
 * health data to that account's owner only. Methods live on one object so tests can replace them.
 */
function headers(accountId: string, extra: Record<string, string> = {}): Record<string, string> {
  const result: Record<string, string> = { 'Content-Type': 'application/json', 'X-Account-Id': accountId, ...extra };
  try {
    const token = localStorage.getItem('auth_token');
    if (token) result.Authorization = `Bearer ${token}`;
  } catch { /* storage unavailable */ }
  return result;
}

async function failure(res: Response): Promise<never> {
  if (res.status === 401) {
    try { localStorage.removeItem('auth_token'); } catch { /* ignore */ }
    window.dispatchEvent(new Event('auth-expired'));
  }
  const body = await res.json().catch(() => null);
  const error = new Error(apiErrorMessage(res.status, body ?? {}).slice(0, 400)) as ApiError;
  error.status = res.status;
  // Connection errors arrive as fixed codes in `message` (key_rejected, rate_limited, …); the screen words them.
  const code = typeof body?.error === 'string' && /^[a-z_]+$/.test(body.error) ? body.error
    : typeof body?.message === 'string' && /^[a-z_]+$/.test(body.message) ? body.message : '';
  if (code) error.code = code;
  error.body = body;
  throw error;
}

async function call<T>(accountId: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${getApiBase()}/wellness${path}`, { ...init, cache: 'no-store', headers: headers(accountId, init.headers as Record<string, string> | undefined) });
  if (!res.ok) return failure(res);
  return res.json() as Promise<T>;
}

function query(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : '';
}

const id = encodeURIComponent;
const send = <T,>(accountId: string, method: string, path: string, body?: unknown) =>
  call<T>(accountId, path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export interface ConnectionUpdate { label?: string; agent_access?: boolean; auto_sync?: boolean; interval_minutes?: number }

export const wellnessApi = {
  overview: (accountId: string, date: string) => call<Overview>(accountId, `/overview${query({ date })}`),
  trends: (accountId: string, from: string, to: string) => call<Trends>(accountId, `/trends${query({ from, to })}`),
  workouts: (accountId: string, params: { type?: string; before?: string | null; limit?: number; from?: string; to?: string } = {}) =>
    call<WorkoutPage>(accountId, `/workouts${query(params)}`),
  workout: (accountId: string, workoutId: string) => call<Workout>(accountId, `/workouts/${id(workoutId)}`),
  apps: (accountId: string) => call<AppsResponse>(accountId, '/apps'),
  connectKey: (accountId: string, provider: string, apiKey: string) =>
    send<{ connection: WellnessConnection }>(accountId, 'POST', '/connections', { provider, api_key: apiKey }),
  /**
   * Device or automation route: the response carries a receive token shown once. Health Connect passes the install id
   * the Android app made, so the same phone keeps one connection.
   */
  createReceiver: (accountId: string, provider: string, device: { device_id?: string } = {}) =>
    send<{ connection: WellnessConnection; ingest_token: string }>(accountId, 'POST', '/connections', { provider, ...device }),
  update: (accountId: string, connectionId: string, patch: ConnectionUpdate) =>
    send<{ connection: WellnessConnection }>(accountId, 'PATCH', `/connections/${id(connectionId)}`, patch),
  sync: (accountId: string, connectionId: string) =>
    send<{ success: true; more: boolean; result: Omit<IngestResult, 'ok'> }>(accountId, 'POST', `/connections/${id(connectionId)}/sync`),
  rotateToken: (accountId: string, connectionId: string) =>
    send<{ connection: WellnessConnection; ingest_token: string }>(accountId, 'POST', `/connections/${id(connectionId)}/token`),
  disconnect: (accountId: string, connectionId: string, purge: boolean) =>
    send<{ success: true; purged: boolean }>(accountId, 'DELETE', `/connections/${id(connectionId)}${purge ? '?purge=1' : ''}`),
  /** One exported file (GPX, TCX, FIT, optionally .gz). The file itself is not kept — only the records read from it. */
  importFile: async (accountId: string, file: File): Promise<IngestResult> => {
    const res = await fetch(`${getApiBase()}/wellness/import${query({ filename: file.name })}`, {
      method: 'POST', cache: 'no-store', body: file, headers: headers(accountId, { 'Content-Type': 'application/octet-stream' }),
    });
    if (!res.ok) return failure(res);
    return res.json() as Promise<IngestResult>;
  },
};
