import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { applyWorkspaceAttribute } from '../design/theme';
import {
  availableWorkspaces,
  isWorkspaceAvailable,
  keepsFrame,
  resolveWorkspace,
  workspaceById,
  workspaceForPath,
  type WorkspaceDefinition,
  type WorkspaceId,
} from './registry';
import { loadLastPath, loadRecentWorkspace, rememberProject, rememberSession, saveLastPath, saveRecentWorkspace, type MemoryScope } from './memory';
import { setBaseTitle } from './title';

/**
 * The workspace frame (docs/app-modes.md "프레임").
 *
 * The frame follows the URL: a workspace URL selects its workspace. Common
 * screens (chat, voice, docs) and settings keep the frame the user came from
 * — per history entry, so Back restores the frame that page was opened in —
 * and fall back to the remembered workspace, then the Assistant.
 *
 * Switching workspaces is navigation only. It never changes the account,
 * permissions or any data, and it returns to the place last opened in that
 * workspace so a session and its composer draft are still there.
 */

export interface WorkspaceContextValue {
  workspace: WorkspaceDefinition;
  /** Released workspaces this user may open, in the fixed order. */
  available: WorkspaceDefinition[];
  scope: MemoryScope;
  /** Go to a workspace: the last place opened there, or its home. */
  switchTo: (id: WorkspaceId, options?: { home?: boolean }) => void;
  /** Where switchTo(id) would go. */
  targetFor: (id: WorkspaceId, options?: { home?: boolean }) => string;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

const ENTRY_STORE = 'awb.ws.entries';
/**
 * React Router gives every freshly loaded document's first entry the key
 * 'default', so that key names no particular page across loads. Its frame is
 * kept for this document only (Back to the first page of this load).
 */
const UNKEYED = 'default';
const LAST_USER = 'awb.ws.lastUser';
const MAX_ENTRIES = 200;

function loadEntries(): Map<string, WorkspaceId> {
  try {
    const raw = sessionStorage.getItem(ENTRY_STORE);
    const parsed = raw ? (JSON.parse(raw) as Array<[string, string]>) : [];
    return new Map(parsed.filter(([key, id]) => key !== UNKEYED && !!workspaceById(id)) as Array<[string, WorkspaceId]>);
  } catch {
    return new Map();
  }
}

function saveEntries(entries: Map<string, WorkspaceId>): void {
  try {
    const list = Array.from(entries.entries()).slice(-MAX_ENTRIES);
    sessionStorage.setItem(ENTRY_STORE, JSON.stringify(list));
  } catch {
    /* per-tab hint only */
  }
}

function useResolved(): {
  workspace: WorkspaceDefinition;
  can: (perm: string) => boolean;
  scope: MemoryScope;
  entries: React.MutableRefObject<Map<string, WorkspaceId>>;
  firstEntry: React.MutableRefObject<WorkspaceId | null>;
  previous: React.MutableRefObject<WorkspaceId | null>;
} {
  const { user, currentAccountId, hasPermission } = useAuth();
  const location = useLocation();
  const scope = useMemo<MemoryScope>(() => ({ userId: user?.id, accountId: currentAccountId }), [user?.id, currentAccountId]);
  const entries = useRef<Map<string, WorkspaceId> | null>(null);
  if (entries.current === null) entries.current = loadEntries();
  const firstEntry = useRef<WorkspaceId | null>(null);
  const previous = useRef<WorkspaceId | null>(null);
  const id = resolveWorkspace({
    pathname: location.pathname,
    entryWorkspace: location.key === UNKEYED ? firstEntry.current : entries.current.get(location.key) ?? null,
    remembered: previous.current ?? loadRecentWorkspace(scope),
    can: hasPermission,
    keepFrame: keepsFrame(location.state),
  });
  return {
    workspace: workspaceById(id)!,
    can: hasPermission,
    scope,
    entries: entries as React.MutableRefObject<Map<string, WorkspaceId>>,
    firstEntry,
    previous,
  };
}

export function WorkspaceProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const { workspace, can, scope, entries, firstEntry, previous } = useResolved();
  // Set while leaving a page the previous user had open: nothing about that
  // page is remembered for the new user.
  const leavingPreviousUser = useRef(false);

  // A different person signed in on this tab: start from their own home
  // instead of the page the previous user left open.
  useEffect(() => {
    if (!user?.id) return;
    let last: string | null = null;
    try { last = sessionStorage.getItem(LAST_USER); sessionStorage.setItem(LAST_USER, user.id); } catch { /* ignore */ }
    if (last && last !== user.id && location.pathname !== '/') {
      // Nothing of the previous user's frame carries over: the new user's own
      // remembered workspace (or the Assistant) decides where '/' lands.
      previous.current = null;
      leavingPreviousUser.current = true;
      navigate('/', { replace: true });
    }
    // Only on sign-in changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  useLayoutEffect(() => {
    applyWorkspaceAttribute(workspace.id);
    setBaseTitle(workspace.title());
  }, [workspace]);

  useEffect(() => () => {
    applyWorkspaceAttribute(null);
    setBaseTitle(null);
  }, []);

  useEffect(() => {
    if (leavingPreviousUser.current) {
      if (location.pathname !== '/') return;
      leavingPreviousUser.current = false;
    }
    previous.current = workspace.id;
    if (location.key === UNKEYED) {
      firstEntry.current = workspace.id;
    } else {
      entries.current.set(location.key, workspace.id);
      saveEntries(entries.current);
    }
    if (isWorkspaceAvailable(workspace, can)) saveRecentWorkspace(scope, workspace.id);
    if (workspaceForPath(location.pathname) === workspace.id) {
      saveLastPath(scope, workspace.id, `${location.pathname}${location.search}`);
    }
    // Dev home's "sessions to reopen" and "recent projects" (ids only; names are re-read).
    const session = matchPath('/sessions/:managerId/:cli/:sessionId', location.pathname);
    if (session?.params.managerId && session.params.cli && session.params.sessionId) {
      rememberSession(scope, { managerId: session.params.managerId, cli: session.params.cli, sessionId: session.params.sessionId });
    }
    const project = location.pathname === '/projects' ? new URLSearchParams(location.search).get('project') : null;
    if (project) rememberProject(scope, project);
  }, [workspace, location.key, location.pathname, location.search, scope, can, entries, firstEntry, previous]);

  const targetFor = useCallback((id: WorkspaceId, options?: { home?: boolean }) => {
    const target = workspaceById(id);
    if (!target) return '/';
    if (options?.home) return target.home;
    return loadLastPath(scope, id) ?? target.home;
  }, [scope]);

  const switchTo = useCallback((id: WorkspaceId, options?: { home?: boolean }) => {
    navigate(targetFor(id, options));
  }, [navigate, targetFor]);

  const value = useMemo<WorkspaceContextValue>(() => ({
    workspace,
    available: availableWorkspaces(can),
    scope,
    switchTo,
    targetFor,
  }), [workspace, can, scope, switchTo, targetFor]);

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

/**
 * The current workspace frame. Outside a WorkspaceProvider (component tests
 * that mount one piece of the shell) it is derived from the URL alone.
 */
export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  const navigate = useNavigate();
  const fallback = useResolved();
  return useMemo(() => ctx ?? {
    workspace: fallback.workspace,
    available: availableWorkspaces(fallback.can),
    scope: fallback.scope,
    switchTo: (id: WorkspaceId) => navigate(workspaceById(id)?.home ?? '/'),
    targetFor: (id: WorkspaceId) => workspaceById(id)?.home ?? '/',
  }, [ctx, fallback.workspace, fallback.can, fallback.scope, navigate]);
}

/** `/` — the remembered workspace's home, or the Assistant on a first visit. */
export function WorkspaceHomeRedirect() {
  const { workspace } = useWorkspace();
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    navigate(`${workspace.home}${location.search}${location.hash}`, { replace: true });
  }, [navigate, workspace.home, location.search, location.hash]);
  return null;
}
