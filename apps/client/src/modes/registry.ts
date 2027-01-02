import { matchPath } from 'react-router-dom';
import { t } from '../i18n/core';

/**
 * Workspaces (작업 공간) — docs/app-modes.md.
 *
 * One login, one domain, one server. A workspace only chooses the frame: its
 * home, title, menu and accent. It never changes the account or a permission;
 * every screen keeps its own permission check and REST/MCP keep theirs.
 *
 * ROUTES is the single classification of every client route. Each route is
 * owned by exactly one workspace, or is common, a setting, or an alias. The
 * route-classification test fails when App.tsx or AdminPage.tsx gains a route
 * that is not listed here.
 *
 * Adding a workspace (e.g. the inventory branch): edit its WORKSPACES entry
 * (released, nav) and its ROUTES rows here, then add the routes in App.tsx.
 */

export type WorkspaceId = 'assistant' | 'dev' | 'business' | 'inventory' | 'wellness' | 'automation';

export interface WorkspaceNavItem {
  key: string;
  path: string;
  label: () => string;
  icon: string;
  /** Active only on this exact path (homes). */
  exact?: boolean;
  /** Shown when the user has any of these permissions. Omitted = everyone. */
  anyPermission?: string[];
  /** Sidebar widget rendered in this place instead of a plain row. */
  widget?: 'teams' | 'missions' | 'reports';
}

export interface WorkspaceDefinition {
  id: WorkspaceId;
  /**
   * false = defined but hidden: not offered in the switcher, not inferred from
   * a URL, never remembered. The inventory branch flips this when it ships.
   */
  released: boolean;
  title: () => string;
  /** Short header label (mobile). */
  shortTitle: () => string;
  description: () => string;
  /** Text glyph; status and meaning never rely on the accent colour alone. */
  icon: string;
  home: string;
  /** Offered in the switcher when the user has any of these. Omitted = everyone. */
  anyPermission?: string[];
  nav: WorkspaceNavItem[];
}

export const WORKSPACES: WorkspaceDefinition[] = [
  {
    id: 'assistant',
    released: true,
    title: () => t('Assistant'),
    shortTitle: () => t('Assistant'),
    description: () => t('One request box that files work in the right workspace'),
    icon: '✦',
    home: '/assistant',
    nav: [
      { key: 'assistant-home', path: '/assistant', label: () => t('Requests'), icon: '✦', exact: true },
      // docs/reports.md — the user's report topics and the ones shared with them; the menu differs per user.
      { key: 'reports', path: '/assistant/reports', label: () => t('Reports'), icon: 'R', widget: 'reports' },
    ],
  },
  {
    id: 'dev',
    released: true,
    title: () => t('Dev'),
    shortTitle: () => t('Dev'),
    description: () => t('Projects, tickets, sessions, terminals and quality checks'),
    icon: '⌘',
    home: '/dev',
    nav: [
      { key: 'dev-home', path: '/dev', label: () => t('Dev home'), icon: '⌂', exact: true },
      { key: 'projects', path: '/projects', label: () => t('Projects'), icon: 'P' },
      // docs/auto-runs.md — agents that improve and test the projects that are turned on, whether anyone is there or not.
      { key: 'auto-runs', path: '/auto-runs', label: () => t('Auto runs'), icon: '↻', anyPermission: ['agent_sessions.use'] },
      { key: 'tickets', path: '/tickets', label: () => t('Tickets'), icon: '#' },
      { key: 'terminals', path: '/terminals', label: () => t('Terminals'), icon: '>', anyPermission: ['terminals.use'] },
      // The screen of Settings → Admin system → Host management, at an address Dev owns (docs/app-modes.md).
      { key: 'hosts', path: '/dev/hosts', label: () => t('Hosts'), icon: 'H', anyPermission: ['admin.access'] },
      { key: 'qa', path: '/qa', label: () => t('QA'), icon: 'Q' },
      { key: 'security', path: '/security', label: () => t('Project security checks'), icon: '🛡' },
      { key: 'ontology-graph', path: '/ontology-graph', label: () => t('Code ontology'), icon: 'G' },
      // docs/play-analytics.md — how people play the games an account ships; reading needs account access only.
      { key: 'play', path: '/play', label: () => t('Play analytics'), icon: '▶' },
    ],
  },
  {
    id: 'business',
    released: true,
    title: () => t('Business operations'),
    shortTitle: () => t('Business'),
    description: () => t('Companies, operations, mail, connectors and marketing'),
    icon: '◈',
    home: '/business/home',
    anyPermission: ['business.manage', 'marketing.manage', 'marketing.approve_spend'],
    nav: [
      { key: 'business-home', path: '/business/home', label: () => t('Business home'), icon: '⌂', exact: true, anyPermission: ['business.manage', 'marketing.manage', 'marketing.approve_spend'] },
      { key: 'business-operations', path: '/business/operations', label: () => t('업무'), icon: '↗', anyPermission: ['business.manage'] },
      { key: 'business-mail', path: '/business/mail', label: () => t('메일'), icon: '✉', anyPermission: ['business.manage'] },
      { key: 'business-cashbook', path: '/business/cashbook', label: () => t('현금출납부'), icon: '▤', anyPermission: ['business.manage'] },
      { key: 'business-trademarks', path: '/business/trademarks', label: () => t('상표'), icon: '◇', anyPermission: ['business.manage'] },
      { key: 'business-connectors', path: '/business/connectors', label: () => t('커넥터'), icon: '⇄', anyPermission: ['business.manage'] },
      { key: 'business', path: '/business', label: () => t('회사 정보'), icon: '◈', exact: true, anyPermission: ['business.manage'] },
      { key: 'marketing', path: '/marketing', label: () => t('Marketing'), icon: 'M', anyPermission: ['marketing.manage', 'marketing.approve_spend'] },
    ],
  },
  {
    // docs/inventory.md — reading needs account access only, so no workspace permission.
    id: 'inventory',
    released: true,
    title: () => t('Inventory'),
    shortTitle: () => t('Inventory'),
    description: () => t('Items, quantities and storage locations'),
    icon: '▦',
    home: '/inventory',
    // Labels are functions so they follow the locale. InventoryApp shows the same rows as tabs on phones.
    nav: [
      { key: 'inventory-home', path: '/inventory', label: () => t('Items & equipment'), icon: '▦', exact: true },
      { key: 'inventory-locations', path: '/inventory/locations', label: () => t('Storage locations'), icon: '▣' },
      { key: 'inventory-reservations', path: '/inventory/reservations', label: () => t('Reservations & loans'), icon: '◆' },
      { key: 'inventory-history', path: '/inventory/history', label: () => t('Stock history'), icon: '≡' },
      { key: 'inventory-export', path: '/inventory/export', label: () => t('Export'), icon: '⇩' },
    ],
  },
  {
    // docs/wellness.md — gathers records from the apps the user already uses. Health data opens to the
    // account owner only (checked by the server on every request), so no workspace permission.
    id: 'wellness',
    released: true,
    title: () => t('Health'),
    shortTitle: () => t('Health'),
    description: () => t('Workouts, sleep and body data gathered from your health apps'),
    icon: '♥',
    home: '/wellness',
    // WellnessApp shows the same rows as tabs on phones.
    nav: [
      { key: 'wellness-home', path: '/wellness', label: () => t('Summary'), icon: '♥', exact: true },
      { key: 'wellness-trends', path: '/wellness/trends', label: () => t('Trends'), icon: '∿' },
      { key: 'wellness-workouts', path: '/wellness/workouts', label: () => t('Workouts'), icon: '↗' },
      { key: 'wellness-apps', path: '/wellness/apps', label: () => t('Connected apps'), icon: '⇄' },
    ],
  },
  {
    id: 'automation',
    released: true,
    title: () => t('Automation & AI'),
    shortTitle: () => t('Automation'),
    description: () => t('Runs, schedules, teams, missions, skills and memory'),
    icon: '⟳',
    home: '/automation',
    nav: [
      { key: 'automation-home', path: '/automation', label: () => t('Runs'), icon: '⌂', exact: true },
      { key: 'actions', path: '/actions', label: () => t('Actions'), icon: 'A' },
      { key: 'functions', path: '/functions', label: () => t('Functions'), icon: 'F' },
      { key: 'schedules', path: '/schedules', label: () => t('Schedules'), icon: 'S' },
      { key: 'teams', path: '/teams', label: () => t('Teams'), icon: 'T', widget: 'teams' },
      { key: 'missions', path: '/missions', label: () => t('Missions'), icon: 'O', widget: 'missions' },
      { key: 'skills', path: '/skills', label: () => t('Skills'), icon: 'S', anyPermission: ['admin.agents'] },
      { key: 'memory', path: '/memory', label: () => t('Memory'), icon: 'M', anyPermission: ['cli_memory.use', 'admin.agents'] },
    ],
  },
];

export const DEFAULT_WORKSPACE: WorkspaceId = 'assistant';

export function workspaceById(id: string | null | undefined): WorkspaceDefinition | null {
  return WORKSPACES.find((w) => w.id === id) ?? null;
}

export function isWorkspaceAvailable(w: WorkspaceDefinition, can: (perm: string) => boolean): boolean {
  return w.released && (!w.anyPermission || w.anyPermission.some(can));
}

export function availableWorkspaces(can: (perm: string) => boolean): WorkspaceDefinition[] {
  return WORKSPACES.filter((w) => isWorkspaceAvailable(w, can));
}

export function navItemVisible(item: WorkspaceNavItem, can: (perm: string) => boolean): boolean {
  return !item.anyPermission || item.anyPermission.some(can);
}

// ─── Route classification ──────────────────────────────────────────────────

export type SettingsArea = 'overview' | 'account' | 'security' | 'connections' | 'admin';
export type CommonArea = 'chat' | 'memo' | 'contacts' | 'voice' | 'docs';

export type RouteClass =
  | { kind: 'workspace'; workspace: WorkspaceId }
  | { kind: 'common'; area: CommonArea }
  | { kind: 'settings'; area: SettingsArea }
  /** Old address kept as a redirect; `to` is where it lands. */
  | { kind: 'alias'; to: string };

export interface RouteEntry {
  /** Path exactly as written in App.tsx (`admin/` prefix for AdminPage children). */
  path: string;
  cls: RouteClass;
}

const ws = (workspace: WorkspaceId): RouteClass => ({ kind: 'workspace', workspace });
const common = (area: CommonArea): RouteClass => ({ kind: 'common', area });
const settings = (area: SettingsArea): RouteClass => ({ kind: 'settings', area });
const alias = (to: string): RouteClass => ({ kind: 'alias', to });

/**
 * Every route, most specific first (matching stops at the first hit).
 * `''` is the index route; `*` the not-found fallback.
 */
export const ROUTES: RouteEntry[] = [
  { path: '', cls: alias('workspace home (remembered, else /assistant)') },

  // Assistant
  { path: 'assistant', cls: ws('assistant') },
  { path: 'assistant/reports', cls: ws('assistant') },
  { path: 'assistant/reports/new', cls: ws('assistant') },
  { path: 'assistant/reports/:topicId', cls: ws('assistant') },

  // Dev
  { path: 'dev', cls: ws('dev') },
  { path: 'dev/hosts', cls: ws('dev') },
  { path: 'projects', cls: ws('dev') },
  { path: 'auto-runs', cls: ws('dev') },
  { path: 'tickets', cls: ws('dev') },
  { path: 'sessions', cls: ws('dev') },
  { path: 'sessions/:managerId', cls: ws('dev') },
  { path: 'sessions/:managerId/:cli/:sessionId', cls: ws('dev') },
  { path: 'sessions/:managerId/:cli/:sessionId/web-preview', cls: ws('dev') },
  { path: 'terminals', cls: ws('dev') },
  { path: 'terminals/:managerId', cls: ws('dev') },
  { path: 'terminals/:managerId/:terminalId', cls: ws('dev') },
  { path: 'qa', cls: ws('dev') },
  { path: 'security', cls: ws('dev') },
  { path: 'ontology-graph', cls: ws('dev') },
  // Play analytics — one App.tsx route; PlayAnalyticsApp routes its own pages
  { path: 'play/*', cls: ws('dev') },

  // Business
  { path: 'business/home', cls: ws('business') },
  { path: 'business', cls: ws('business') },
  { path: 'business/operations', cls: ws('business') },
  { path: 'business/cashbook', cls: ws('business') },
  { path: 'business/trademarks', cls: ws('business') },
  { path: 'business/mail', cls: ws('business') },
  { path: 'business/connectors', cls: ws('business') },
  { path: 'marketing', cls: ws('business') },
  { path: 'marketing/contacts', cls: ws('business') },
  { path: 'marketing/:campaignId', cls: ws('business') },

  // Inventory — one App.tsx route; InventoryApp routes its own pages
  { path: 'inventory/*', cls: ws('inventory') },

  // Health — one App.tsx route; WellnessApp routes its own pages
  { path: 'wellness/*', cls: ws('wellness') },

  // Automation & AI
  { path: 'automation', cls: ws('automation') },
  { path: 'actions', cls: ws('automation') },
  { path: 'functions', cls: ws('automation') },
  { path: 'schedules', cls: ws('automation') },
  { path: 'teams', cls: ws('automation') },
  { path: 'missions', cls: ws('automation') },
  { path: 'missions/:missionId', cls: ws('automation') },
  { path: 'skills', cls: ws('automation') },
  { path: 'memory', cls: ws('automation') },
  { path: 'memory/:managerId', cls: ws('automation') },

  // Common in every workspace
  { path: 'chat', cls: common('chat') },
  { path: 'chat/:roomId', cls: common('chat') },
  { path: 'memo', cls: common('memo') },
  { path: 'memo/:memoId', cls: common('memo') },
  { path: 'contacts', cls: common('contacts') },
  { path: 'contacts/:contactId', cls: common('contacts') },
  { path: 'voice', cls: common('voice') },
  { path: 'library', cls: common('docs') },
  { path: 'resources', cls: common('docs') },

  // Settings (common)
  { path: 'settings', cls: settings('overview') },
  { path: 'settings/defaults', cls: settings('account') },
  { path: 'settings/users', cls: settings('account') },
  { path: 'settings/security', cls: settings('security') },
  { path: 'settings/password-manager', cls: settings('security') },
  { path: 'settings/credentials', cls: settings('security') },
  { path: 'settings/api-keys', cls: settings('security') },
  { path: 'settings/connections', cls: settings('connections') },
  { path: 'settings/channels', cls: settings('connections') },
  { path: 'settings/mcp', cls: settings('connections') },
  { path: 'settings/mcp-servers', cls: settings('connections') },
  { path: 'settings/claude-profiles', cls: settings('connections') },
  { path: 'settings/admin', cls: settings('admin') },
  { path: 'hosts', cls: settings('admin') },
  { path: 'admin/users', cls: settings('admin') },
  { path: 'admin/settings', cls: settings('admin') },
  { path: 'admin/voice', cls: settings('admin') },
  { path: 'admin/migration', cls: settings('admin') },
  { path: 'admin/workflow-health', cls: settings('admin') },
  { path: 'admin/skill-registry', cls: settings('admin') },
  { path: 'admin/logs', cls: settings('admin') },
  { path: 'admin/agent-logs', cls: settings('admin') },

  // Old addresses kept as redirects
  { path: 'ws/:wsId/*', cls: alias('same path without /ws/:wsId') },
  { path: 'agents/*', cls: alias('/sessions') },
  { path: 'dashboard', cls: alias('/sessions') },
  { path: 'boards/*', cls: alias('/tickets') },
  { path: 'board/settings', cls: alias('/tickets') },
  { path: 'orchestration/*', cls: alias('/teams or /missions') },
  { path: 'settings/agent-site-access', cls: alias('/settings/password-manager') },
  { path: 'settings/members', cls: alias('/settings/users') },
  { path: 'settings/ownership', cls: alias('/settings/defaults') },
  { path: 'settings/workspace', cls: alias('/settings/defaults') },
  { path: 'users', cls: alias('/settings/users') },
  { path: 'channels', cls: alias('/settings/channels') },
  { path: 'api-keys', cls: alias('/settings/api-keys') },
  { path: 'credentials', cls: alias('/settings/credentials') },
  { path: 'catalog', cls: alias('/functions') },
  { path: 'claude-backend-profiles', cls: alias('/settings/claude-profiles') },
  { path: 'admin', cls: alias('/admin/users') },
  { path: 'admin/agent-manager', cls: alias('/hosts') },
  { path: 'admin/skills', cls: alias('/skills') },
  { path: 'admin/global-credentials', cls: alias('/settings/credentials') },
  { path: 'admin/claude-backend-profiles', cls: alias('/settings/claude-profiles') },
  { path: 'admin/functions', cls: alias('/functions') },
  { path: 'admin/*', cls: alias('/admin/users') },
  { path: '*', cls: alias('not found page') },
];

/** Classify a pathname. Unknown paths return null. */
export function classifyPath(pathname: string): RouteEntry | null {
  for (const entry of ROUTES) {
    if (entry.path === '*') continue;
    const pattern = `/${entry.path}`;
    if (matchPath({ path: pattern, end: true }, pathname)) return entry;
  }
  return null;
}

/**
 * The released workspace that owns this URL, or null for common, settings,
 * aliases and unknown paths (those keep the current workspace frame).
 */
export function workspaceForPath(pathname: string): WorkspaceId | null {
  const entry = classifyPath(pathname);
  if (!entry || entry.cls.kind !== 'workspace') return null;
  return workspaceById(entry.cls.workspace)?.released ? entry.cls.workspace : null;
}

/**
 * Router `state` for a link that opens its page inside the current frame.
 * Operators are common to every workspace, so their sessions use it: an
 * operator picked in the Assistant stays in the Assistant instead of moving
 * the frame to Dev, which owns `/sessions/...`. The state lives in the
 * history entry, so Back and reload keep the frame.
 */
export const KEEP_FRAME = { awbKeepFrame: true } as const;

/** True when a location's router state asks to keep the current frame. */
export function keepsFrame(state: unknown): boolean {
  return !!state && typeof state === 'object' && (state as { awbKeepFrame?: unknown }).awbKeepFrame === true;
}

/**
 * Frame workspace for a location: the URL owner first, then the workspace the
 * user was in when this history entry was opened, then the remembered one,
 * then the default. Unreleased or unavailable workspaces are skipped except
 * when the URL itself names a released one (the page shows its own
 * permission notice). With `keepFrame` the history entry and the remembered
 * workspace come before the URL owner, which is only the fallback.
 */
export function resolveWorkspace(input: {
  pathname: string;
  entryWorkspace?: string | null;
  remembered?: string | null;
  can: (perm: string) => boolean;
  keepFrame?: boolean;
}): WorkspaceId {
  const owned = workspaceForPath(input.pathname);
  if (owned && !input.keepFrame) return owned;
  for (const candidate of [input.entryWorkspace, input.remembered]) {
    const w = workspaceById(candidate);
    if (w && isWorkspaceAvailable(w, input.can)) return w.id;
  }
  if (owned) return owned;
  const fallback = workspaceById(DEFAULT_WORKSPACE)!;
  if (isWorkspaceAvailable(fallback, input.can)) return fallback.id;
  return availableWorkspaces(input.can)[0]?.id ?? 'dev';
}

/** Active state of a nav item for a pathname. */
export function navItemActive(item: Pick<WorkspaceNavItem, 'path' | 'exact'>, pathname: string): boolean {
  if (item.exact) return pathname === item.path;
  return pathname === item.path || pathname.startsWith(`${item.path}/`);
}
