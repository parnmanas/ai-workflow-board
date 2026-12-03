import { getActiveAccountId } from '../api';
import { getServerBaseUrl } from '../serverConfig';
import type { VaultScope } from './personalVault.crypto';
import type { TypingRequest } from './siteTyping';
import { providerResult, type GithubActionResult, type GithubActionTarget, type SiteLogin } from './siteAccessGithub';

export interface SiteTarget extends GithubActionTarget {
  origin: string;
  connectionId: string;
  hostId: string;
  runtimeKeyId: string;
  runtimeIdentity: string;
}
export interface Permission {
  id: string;
  status: string;
  target: SiteTarget;
  canonical: string | null;
  expiresAt: string;
  grantExpiresAt: string;
  result?: GithubActionResult;
}
export interface SiteState extends VaultScope {
  enabled: boolean;
  generation: string | null;
  publicKey: string | null;
  runtimeKeys: { id: string; hostId: string; runtimeIdentity: string; scope: string }[];
  grants: Permission[];
  pending: Permission[];
  typing?: TypingRequest[];
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function requireMatch(condition: boolean): asserts condition {
  if (!condition) throw new Error('Site access unavailable');
}
export function requirePage(scope: VaultScope, token: string | null, signal: AbortSignal) {
  requireMatch(
    !!token &&
      !signal.aborted &&
      window.isSecureContext &&
      window.top === window &&
      !document.hidden &&
      (!getServerBaseUrl() || getServerBaseUrl() === location.origin) &&
      getActiveAccountId() === scope.accountId &&
      localStorage.getItem('auth_token') === token,
  );
}

export async function siteRequest<T>(
  scope: VaultScope,
  token: string | null,
  signal: AbortSignal,
  path: string,
  data?: object,
): Promise<T> {
  requirePage(scope, token, signal);
  const parts = path.split('/');
  const known =
    data === undefined
      ? path === ''
      : ['/activation', '/activate', '/disable', '/grants'].includes(path) ||
        (parts.length === 4 &&
          parts[0] === '' &&
          uuid.test(parts[2]) &&
          ((parts[1] === 'grants' && ['confirm', 'revoke'].includes(parts[3])) ||
            (parts[1] === 'actions' && ['reserve', 'complete'].includes(parts[3])) ||
            (parts[1] === 'typing' && ['approve', 'reject'].includes(parts[3]))));
  requireMatch(known);
  const res = await fetch('/api/site-access' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Account-Id': scope.accountId,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    credentials: 'omit',
    redirect: 'error',
    mode: 'same-origin',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (!res.ok) throw new Error('Site access unavailable');
  const result: T = await res.json();
  requirePage(scope, token, signal);
  return result;
}
function fresh(timestamp: string, maxMs: number) {
  const time = Date.parse(timestamp);
  return time > Date.now() && time <= Date.now() + maxMs + 5000;
}
export function checkActivation(canonical: string, scope: VaultScope, state: SiteState, publicKey: string) {
  const value = JSON.parse(canonical);
  requireMatch(
    uuid.test(value.id) &&
      fresh(value.expiresAt, 120_000) &&
      JSON.stringify({
        protocol: 'awb-site-access-v1',
        purpose: 'activate',
        id: value.id,
        userId: scope.userId,
        accountId: scope.accountId,
        generation: state.generation,
        publicKey,
        expiresAt: value.expiresAt,
      }) === canonical,
  );
}
function ordered(target: SiteTarget) {
  return {
    origin: 'https://api.github.com',
    connectionId: target.connectionId,
    repoOwner: target.repoOwner,
    repo: target.repo,
    hostId: target.hostId,
    runtimeKeyId: target.runtimeKeyId,
    runtimeIdentity: target.runtimeIdentity,
    operation: target.operation,
  };
}
export function checkTarget(actual: SiteTarget, expected: SiteTarget) {
  requireMatch(
    actual.origin === 'https://api.github.com' &&
      expected.origin === actual.origin &&
      uuid.test(expected.hostId) &&
      uuid.test(expected.connectionId) &&
      uuid.test(expected.runtimeKeyId) &&
      /^rt-[a-f0-9]{16}$/.test(expected.runtimeIdentity) &&
      /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(expected.repoOwner) &&
      /^[a-z0-9._-]{1,100}$/i.test(expected.repo) &&
      expected.repo !== '.' &&
      expected.repo !== '..' &&
      ['read_repository', 'star_repository'].includes(expected.operation) &&
      JSON.stringify(ordered(actual)) === JSON.stringify(ordered(expected)),
  );
}
export function checkIntent(
  permission: Permission,
  expected: SiteTarget,
  state: SiteState,
  purpose: 'grant' | 'star' | 'read',
): string {
  checkTarget(permission.target, expected);
  const { id, expiresAt, grantExpiresAt, canonical } = permission;
  const read = expected.operation === 'read_repository';
  requireMatch(
    uuid.test(id) &&
      !!canonical &&
      (purpose === 'grant' || (purpose === 'read') === read) &&
      fresh(grantExpiresAt, 600_000) &&
      fresh(expiresAt, purpose === 'grant' ? 120_000 : 180_000) &&
      Date.parse(expiresAt) <= Date.parse(grantExpiresAt) &&
      JSON.stringify({
        protocol: 'awb-site-access-v1',
        purpose,
        id,
        generation: state.generation,
        userId: state.userId,
        accountId: state.accountId,
        grantExpiresAt,
        expiresAt,
        target: ordered(expected),
        method: read ? 'GET' : 'PUT',
        path: (read ? '/repos/' : '/user/starred/') + expected.repoOwner + '/' + expected.repo,
        body: null,
      }) === canonical,
  );
  return canonical;
}

export async function runInProviderWorker(
  target: SiteTarget,
  entry: SiteLogin,
  signal: AbortSignal,
  dispatchExpiresAt: string,
): Promise<GithubActionResult> {
  if (signal.aborted || !fresh(dispatchExpiresAt, 15_000)) return { outcome: 'failed' };
  const worker = new Worker(new URL('./siteAccessProvider.worker.ts', import.meta.url), { type: 'module' });
  return new Promise((resolve) => {
    const end = (result: GithubActionResult) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(timer);
      worker.terminate();
      resolve(result);
    };
    const stop = () => end({ outcome: 'unknown' });
    const timer = setTimeout(stop, 20_000);
    signal.addEventListener('abort', stop, { once: true });
    worker.onmessage = (event) => end(providerResult(target.operation, event.data));
    worker.onerror = stop;
    worker.onmessageerror = stop;
    worker.postMessage({
      target: { repoOwner: target.repoOwner, repo: target.repo, operation: target.operation },
      entry: { origin: entry.origin, username: entry.username, password: entry.password },
      deadline: Date.parse(dispatchExpiresAt),
    });
  });
}
