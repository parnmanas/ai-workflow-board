import { useCallback, useEffect, useMemo } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { usePageQuery } from '../hooks/usePageQuery';
import { useWorkspace } from '../modes/WorkspaceContext';
import { loadProjectScope, loadRecentProjects, saveProjectScope } from '../modes/memory';
import { useProjects } from './useProjects';
import {
  PROJECT_SCOPE_PARAM,
  isProjectId,
  parseProjectScope,
  resolveProjectScope,
  scopeIsKnown,
  type ProjectScope,
} from './projectScope';

/**
 * The shared "current project" of tickets · QA · security checks · code
 * ontology (projects/projectScope.ts). The URL wins (`?project=`); without it
 * the remembered choice is put into the URL (replace), so a reload, Back and
 * the workspace's remembered last path all show the same project. Choosing a
 * project saves it for the other three screens.
 */
export function useProjectScope() {
  const { currentAccountId } = useAuth();
  const { scope: memory } = useWorkspace();
  const [params, updateQuery] = usePageQuery();
  const { projects, loading, error } = useProjects(currentAccountId || '');

  const fromUrl = parseProjectScope(params.get(PROJECT_SCOPE_PARAM));
  const remembered = parseProjectScope(loadProjectScope(memory));
  const listReady = !loading && !error;
  const scope: ProjectScope = useMemo(() => fromUrl ?? resolveProjectScope({
    remembered,
    recent: loadRecentProjects(memory),
    projects: listReady ? projects : null,
  }), [fromUrl, remembered, memory, listReady, projects]);

  const setScope = useCallback((next: ProjectScope) => {
    saveProjectScope(memory, next);
    updateQuery({ [PROJECT_SCOPE_PARAM]: next === 'all' ? null : next });
  }, [memory, updateQuery]);

  useEffect(() => {
    // A remembered or linked project that no longer exists in this account.
    if (listReady && !scopeIsKnown(scope, projects)) { setScope('all'); return; }
    if (fromUrl) { saveProjectScope(memory, fromUrl); return; }
    if (scope !== 'all') updateQuery({ [PROJECT_SCOPE_PARAM]: scope });
  }, [fromUrl, scope, listReady, projects, memory, setScope, updateQuery]);

  /** Save a choice that the screen writes into the URL itself (tickets: with its other filters). */
  const remember = useCallback((next: ProjectScope) => saveProjectScope(memory, next), [memory]);

  const projectName = useCallback((id: string | null | undefined) => (id ? projects.find((p) => p.id === id)?.name || '' : ''), [projects]);

  return {
    scope,
    setScope,
    remember,
    projects,
    loading,
    /** The scope's project id, or '' for "all" / "no project". */
    projectId: isProjectId(scope) ? scope : '',
    projectName,
  };
}
