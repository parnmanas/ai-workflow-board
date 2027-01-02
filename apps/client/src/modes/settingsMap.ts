import { t } from '../i18n/core';
import type { SettingsArea } from './registry';

/**
 * Common settings (공통 설정) — the same in every workspace, reached from the
 * header in every workspace (docs/app-modes.md "설정 → 보안").
 *
 * Each screen keeps its existing route, permission check and data owner. This
 * file only groups the existing screens; it never moves secret data or widens
 * who may open a screen.
 */

export interface SettingsDestination {
  key: string;
  path: string;
  title: () => string;
  description: () => string;
  icon: string;
  /** Shown only with this permission (the screen still checks it itself). */
  permission?: string;
  /** Badge source in the sidebar (counts from NotificationContext; `managerUpdates` is a dot, runtime/useOutdatedManagers.ts). */
  badge?: 'pendingUsers' | 'agentErrors' | 'managerUpdates';
}

export interface SettingsGroup {
  area: Exclude<SettingsArea, 'overview'>;
  /** Hub page for this group. */
  path: string;
  title: () => string;
  description: () => string;
  icon: string;
  /** Whole group needs this permission. */
  permission?: string;
  items: SettingsDestination[];
}

export const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    area: 'security',
    path: '/settings/security',
    title: () => t('Security'),
    description: () => t('Personal passwords, account and project credentials, and API keys — each on its own screen. Workspaces only link here; they never show secret values.'),
    icon: '🔒',
    items: [
      {
        key: 'password-manager',
        path: '/settings/password-manager',
        // Same name as the screen's own heading; the description says it is personal.
        title: () => t('Password manager'),
        description: () => t('Personal passwords — your own vault of server-stored logins and agent access by host. Only you see it.'),
        icon: 'P',
      },
      {
        key: 'credentials',
        path: '/settings/credentials',
        title: () => t('Credentials'),
        description: () => t('Account, team and project credentials used by resources and agents. Projects reference them by name.'),
        icon: 'C',
      },
      {
        key: 'api-keys',
        path: '/settings/api-keys',
        title: () => t('API Keys'),
        description: () => t('MCP API keys for agents and external clients.'),
        icon: 'K',
      },
    ],
  },
  {
    area: 'connections',
    path: '/settings/connections',
    title: () => t('Connections'),
    description: () => t('Notification channels, MCP connections and Claude profiles shared by every workspace.'),
    icon: '⇄',
    items: [
      {
        key: 'channels',
        path: '/settings/channels',
        title: () => t('Channels'),
        description: () => t('Notification channels connected to this account.'),
        icon: 'N',
      },
      {
        key: 'mcp-connections',
        path: '/settings/mcp',
        title: () => t('MCP connections'),
        description: () => t('Connect ChatGPT or Claude to AWB with Google.'),
        icon: 'M',
      },
      {
        key: 'session-mcp-servers',
        path: '/settings/mcp-servers',
        title: () => t('Session MCP servers'),
        description: () => t('Add an MCP server once and use it in every session.'),
        icon: 'T',
        permission: 'agent_sessions.use',
      },
      {
        key: 'claude-profiles',
        path: '/settings/claude-profiles',
        title: () => t('Claude Profiles'),
        description: () => t('Claude backend definitions and account settings.'),
        icon: 'C',
      },
    ],
  },
  {
    area: 'account',
    path: '/settings/defaults',
    title: () => t('Account & work defaults'),
    description: () => t('Who can sign in and the defaults new work starts with.'),
    icon: '◎',
    items: [
      {
        key: 'work-defaults',
        path: '/settings/defaults',
        title: () => t('Work defaults'),
        description: () => t('Ticket dispatch, agent response language, harness and clone policy defaults.'),
        icon: 'W',
      },
      {
        key: 'users',
        path: '/settings/users',
        title: () => t('Login users'),
        description: () => t('Approve or disable login users. Each user has a personal account.'),
        icon: 'U',
        permission: 'admin.access',
      },
    ],
  },
  {
    area: 'admin',
    path: '/settings/admin',
    title: () => t('Admin system'),
    description: () => t('Hosts, users, system and voice settings, Live Import, health, the server Skill Registry and logs.'),
    icon: '⚙',
    permission: 'admin.access',
    items: [
      { key: 'hosts', path: '/hosts', title: () => t('Host management'), description: () => t('Runtime hosts, their CLIs, updates and session checks.'), icon: 'H', badge: 'managerUpdates' },
      { key: 'admin-users', path: '/admin/users', title: () => t('User Administration'), description: () => t('Approve and manage user accounts across the instance.'), icon: 'U', badge: 'pendingUsers' },
      { key: 'system-settings', path: '/admin/settings', title: () => t('System Settings'), description: () => t('Embedding, MCP session, and self-improvement configuration.'), icon: 'S' },
      { key: 'voice', path: '/admin/voice', title: () => t('Voice settings'), description: () => t('Speech engines for voice input, spoken replies and announcements.'), icon: 'V' },
      { key: 'migration', path: '/admin/migration', title: () => t('Live Import'), description: () => t('Pull this instance\'s data from a live source AWB server.'), icon: 'I' },
      { key: 'workflow-health', path: '/admin/workflow-health', title: () => t('Workflow Health'), description: () => t('Agent token usage and cost — recent window and all-time'), icon: 'H' },
      { key: 'skill-registry', path: '/admin/skill-registry', title: () => t('Skill Registry'), description: () => t('Server-wide skill registry. Separate from the Skills each workspace assigns.'), icon: 'R' },
      { key: 'server-logs', path: '/admin/logs', title: () => t('Server Logs'), description: () => t('Server log stream.'), icon: 'L' },
      { key: 'agent-logs', path: '/admin/agent-logs', title: () => t('Agent Logs'), description: () => t('Logs reported by agents and hosts.'), icon: 'G', badge: 'agentErrors' },
    ],
  },
];

export function visibleSettingsGroups(can: (perm: string) => boolean): SettingsGroup[] {
  return SETTINGS_GROUPS
    .filter((g) => !g.permission || can(g.permission))
    .map((g) => ({ ...g, items: g.items.filter((i) => !i.permission || can(i.permission)) }))
    .filter((g) => g.items.length > 0);
}

/** The settings group a pathname belongs to (hub or one of its screens). */
export function settingsGroupForPath(pathname: string): SettingsGroup | null {
  for (const g of SETTINGS_GROUPS) {
    if (pathname === g.path) return g;
    if (g.items.some((i) => pathname === i.path || pathname.startsWith(`${i.path}/`))) return g;
  }
  return null;
}
