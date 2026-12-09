import { t as translate } from '../i18n/core';
import type { WorkspaceFolderRepoRef } from '../types';

/**
 * The Dev workspace's current project (docs/app-modes.md "프로젝트별 보기").
 *
 * Tickets, QA, project security checks and the code ontology all show one
 * project at a time. The choice is shared by those screens, lives in the URL
 * (`?project=<id>` | `?project=none`) and is remembered per user + account in
 * this browser (`modes/memory.ts` `project-scope`), so moving between them
 * keeps the same project. React-free — `test/project-scope.test.mjs` imports it.
 *
 *   'all'  — every project (the old view)
 *   'none' — records that name no project (host / external checks, unassigned)
 *   <id>   — one project
 */
export type ProjectScope = 'all' | 'none' | (string & {});

export const PROJECT_SCOPE_PARAM = 'project';

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** A URL / stored value as a scope; anything else is "not given". */
export function parseProjectScope(raw: unknown): ProjectScope | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (value === 'all') return 'all';
  if (value === 'none' || value === 'unassigned') return 'none';
  return ID.test(value) && value !== '__new__' ? value : null;
}

export function isProjectId(scope: ProjectScope | null | undefined): scope is string {
  return !!scope && scope !== 'all' && scope !== 'none';
}

/**
 * The scope to show when the URL does not name one: the remembered choice,
 * else the most recently opened project that still exists, else every project.
 * `projects` is null while the list is loading (a remembered id is trusted
 * until the list arrives; `scopeIsKnown` then drops a stale one).
 */
export function resolveProjectScope(input: {
  url?: string | null;
  remembered?: ProjectScope | null;
  recent?: readonly string[];
  projects: ReadonlyArray<{ id: string }> | null;
}): ProjectScope {
  const fromUrl = parseProjectScope(input.url);
  if (fromUrl) return fromUrl;
  const remembered = parseProjectScope(input.remembered);
  if (remembered) return remembered;
  if (input.projects) {
    const known = new Set(input.projects.map((p) => p.id));
    const recent = (input.recent || []).find((id) => known.has(id));
    if (recent) return recent;
  }
  return 'all';
}

export function scopeIsKnown(scope: ProjectScope, projects: ReadonlyArray<{ id: string }>): boolean {
  return !isProjectId(scope) || projects.some((p) => p.id === scope);
}

/** Does a record that belongs to `projectIds` show under `scope`? */
export function inProjectScope(scope: ProjectScope | '' | null | undefined, projectIds: ReadonlyArray<string | null | undefined>): boolean {
  const ids = projectIds.filter((id): id is string => !!id);
  if (!scope || scope === 'all') return true;
  if (scope === 'none' || scope === 'unassigned') return ids.length === 0;
  return ids.includes(scope);
}

function repoRefProject(ref: WorkspaceFolderRepoRef | null | undefined): string | null {
  return ref?.project_id || ref?.resource_id || null;
}

interface QaScenarioProjects {
  project_id?: string | null;
  repo_ref?: WorkspaceFolderRepoRef | null;
  roles?: ReadonlyArray<{ project_id?: string | null; repo_ref?: WorkspaceFolderRepoRef | null }> | null;
}

/**
 * Projects a QA scenario tests: its main project, else the project of the
 * repository it checks out (most stored scenarios set only `repo_ref`), and
 * every role's project in a coordinated scenario.
 */
export function qaScenarioProjectIds(s: QaScenarioProjects): string[] {
  const out: string[] = [];
  const add = (id: string | null | undefined) => { if (id && !out.includes(id)) out.push(id); };
  add(s.project_id || repoRefProject(s.repo_ref));
  for (const role of s.roles || []) add(role.project_id || repoRefProject(role.repo_ref));
  return out;
}

/** The one project a scenario row is labelled with. */
export function qaScenarioMainProjectId(s: QaScenarioProjects): string | null {
  return qaScenarioProjectIds(s)[0] ?? null;
}

/**
 * The project a security profile inspects. Host and external (URL) checks and
 * the AWB-self code check name no project, so they show under "no project".
 */
export function securityProfileProjectIds(p: { target_resource_id?: string | null; target_kind?: string | null }): string[] {
  if (p.target_kind === 'host' || p.target_kind === 'url') return [];
  return p.target_resource_id ? [p.target_resource_id] : [];
}

export interface ProjectScopeOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/**
 * Picker options: every project (by name), then "no project", with a record
 * count when the screen knows it. `allowAll: false` (the code ontology builds
 * one repository) drops "all" and "no project" and starts with a prompt.
 */
export function projectScopeOptions(
  projects: ReadonlyArray<{ id: string; name: string }>,
  scope: ProjectScope,
  options: { allowAll?: boolean; counts?: Record<string, number> | null; prompt?: string } = {},
): ProjectScopeOption[] {
  const allowAll = options.allowAll !== false;
  const counts = options.counts || null;
  const withCount = (label: string, key: string) => (counts ? `${label} (${counts[key] ?? 0})` : label);
  const sorted = [...projects].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
  const out: ProjectScopeOption[] = allowAll
    ? [{ value: 'all', label: withCount(translate('모든 프로젝트'), 'all') }]
    : [{ value: '', label: options.prompt || translate('Select a project…'), disabled: true }];
  for (const p of sorted) out.push({ value: p.id, label: withCount(p.name || p.id, p.id) });
  if (isProjectId(scope) && !projects.some((p) => p.id === scope)) {
    out.push({ value: scope, label: translate('알 수 없는 프로젝트 ({0}…)', { 0: scope.slice(0, 8) }) });
  }
  if (allowAll) out.push({ value: 'none', label: withCount(translate('No project'), 'none') });
  return out;
}

/** Record counts per scope option ('all', 'none', each project id). */
export function projectScopeCounts<T>(rows: readonly T[], projectIdsOf: (row: T) => readonly string[]): Record<string, number> {
  const counts: Record<string, number> = { all: rows.length, none: 0 };
  for (const row of rows) {
    const ids = projectIdsOf(row);
    if (ids.length === 0) counts.none += 1;
    for (const id of ids) counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}
