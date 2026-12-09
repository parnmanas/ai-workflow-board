import { workspaceById, workspaceForPath, type WorkspaceId } from './registry';

/**
 * Per-user, per-account navigation memory in this browser (docs/app-modes.md
 * "최근 작업 공간 기억").
 *
 * Only navigation hints are stored: a workspace id, recently opened project
 * ids and session addresses, and the assistant's recent result links. Every
 * key carries the login user id AND the account id, so a different sign-in
 * on the same browser never reads another user's or account's entries.
 * Display always re-reads names through the permissioned API; an id that the
 * current account cannot see is simply not shown.
 */

export interface MemoryScope {
  userId: string | null | undefined;
  accountId: string | null | undefined;
}

const PREFIX = 'awb.ws.v1';
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_PROJECTS = 8;
const MAX_SESSIONS = 8;
const MAX_RESULTS = 12;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function memoryKey(scope: MemoryScope, name: string): string | null {
  if (!scope.userId || !scope.accountId) return null;
  if (!ID.test(scope.userId) || !ID.test(scope.accountId)) return null;
  return `${PREFIX}:${scope.userId}:${scope.accountId}:${name}`;
}

function read<T>(scope: MemoryScope, name: string, fallback: T): T {
  const key = memoryKey(scope, name);
  const store = storage();
  if (!key || !store) return fallback;
  try {
    const raw = store.getItem(key);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function write(scope: MemoryScope, name: string, value: unknown): void {
  const key = memoryKey(scope, name);
  const store = storage();
  if (!key || !store) return;
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked — navigation still works without memory */
  }
}

export function loadRecentWorkspace(scope: MemoryScope): WorkspaceId | null {
  const value = read<unknown>(scope, 'workspace', null);
  return typeof value === 'string' && workspaceById(value) ? (value as WorkspaceId) : null;
}

export function saveRecentWorkspace(scope: MemoryScope, id: WorkspaceId): void {
  if (loadRecentWorkspace(scope) !== id) write(scope, 'workspace', id);
}

/**
 * Where the user last was inside each workspace, so switching back returns to
 * the same session or list (its composer draft is kept by sessionDraft.ts).
 * A stored path is used only when the URL still belongs to that workspace.
 */
export function loadLastPath(scope: MemoryScope, id: WorkspaceId): string | null {
  const raw = read<unknown>(scope, 'last-paths', {});
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[id] : null;
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.length > 512) return null;
  return workspaceForPath(value.split(/[?#]/)[0]) === id ? value : null;
}

export function saveLastPath(scope: MemoryScope, id: WorkspaceId, path: string): void {
  if (!path.startsWith('/') || path.startsWith('//') || path.length > 512) return;
  if (workspaceForPath(path.split(/[?#]/)[0]) !== id) return;
  const raw = read<unknown>(scope, 'last-paths', {});
  const current = raw && typeof raw === 'object' ? { ...(raw as Record<string, string>) } : {};
  if (current[id] === path) return;
  current[id] = path;
  write(scope, 'last-paths', current);
}

function ids(value: unknown, max: number): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && ID.test(v)).slice(0, max) : [];
}

export function loadRecentProjects(scope: MemoryScope): string[] {
  return ids(read<unknown>(scope, 'projects', []), MAX_PROJECTS);
}

export function rememberProject(scope: MemoryScope, projectId: string): void {
  if (!ID.test(projectId) || projectId === '__new__') return;
  const next = [projectId, ...loadRecentProjects(scope).filter((id) => id !== projectId)].slice(0, MAX_PROJECTS);
  write(scope, 'projects', next);
}

/**
 * The Dev workspace's current project for tickets · QA · security checks ·
 * code ontology: 'all', 'none' or a project id (projects/projectScope.ts).
 */
export function loadProjectScope(scope: MemoryScope): string | null {
  const value = read<unknown>(scope, 'project-scope', null);
  return typeof value === 'string' && ID.test(value) && value !== '__new__' ? value : null;
}

export function saveProjectScope(scope: MemoryScope, value: string): void {
  if (!ID.test(value) || value === '__new__' || loadProjectScope(scope) === value) return;
  write(scope, 'project-scope', value);
}

export interface RecentSession {
  managerId: string;
  cli: string;
  sessionId: string;
  at: string;
}

export function loadRecentSessions(scope: MemoryScope): RecentSession[] {
  const raw = read<unknown>(scope, 'sessions', []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is RecentSession => !!s && typeof s === 'object'
    && ID.test((s as RecentSession).managerId) && ID.test((s as RecentSession).cli) && ID.test((s as RecentSession).sessionId)
    && typeof (s as RecentSession).at === 'string').slice(0, MAX_SESSIONS);
}

export function rememberSession(scope: MemoryScope, session: Omit<RecentSession, 'at'>, now = new Date()): void {
  if (!ID.test(session.managerId) || !ID.test(session.cli) || !ID.test(session.sessionId)) return;
  const same = (s: RecentSession) => s.managerId === session.managerId && s.cli === session.cli && s.sessionId === session.sessionId;
  const next = [{ ...session, at: now.toISOString() }, ...loadRecentSessions(scope).filter((s) => !same(s))].slice(0, MAX_SESSIONS);
  write(scope, 'sessions', next);
}

/** A link to a record the assistant created through a workspace's own service. */
export interface AssistantResult {
  key: string;
  workspace: WorkspaceId;
  kind: string;
  title: string;
  status: string;
  path: string;
  at: string;
}

export function loadAssistantResults(scope: MemoryScope): AssistantResult[] {
  const raw = read<unknown>(scope, 'assistant-results', []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is AssistantResult => !!r && typeof r === 'object'
    && typeof (r as AssistantResult).key === 'string' && !!workspaceById((r as AssistantResult).workspace)
    && typeof (r as AssistantResult).path === 'string' && (r as AssistantResult).path.startsWith('/')
    && typeof (r as AssistantResult).title === 'string').slice(0, MAX_RESULTS);
}

export function rememberAssistantResult(scope: MemoryScope, result: AssistantResult): void {
  const next = [result, ...loadAssistantResults(scope).filter((r) => r.key !== result.key)].slice(0, MAX_RESULTS);
  write(scope, 'assistant-results', next);
}
