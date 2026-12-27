import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [sidebarSource, adminPageSource, agentManagerPageSource, appSource] = await Promise.all([
  readFile(new URL('../src/components/Sidebar.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/admin/AdminPage.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/admin/AgentManagerPage.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/App.tsx', import.meta.url), 'utf8'),
]);

test('ADMIN navigation omits standalone QA, Column Policies, and Agent Manager items', () => {
  assert.doesNotMatch(sidebarSource, /label:\s*'QA Tests'/);
  assert.doesNotMatch(sidebarSource, /label:\s*'Column Policies'/);
  assert.doesNotMatch(sidebarSource, /label:\s*'Agent Manager'/);
});

test('legacy Agent Manager URL redirects into account HOSTS management', () => {
  assert.match(
    adminPageSource,
    /path="agent-manager"[\s\S]*WorkRouteRedirect path="hosts"/,
  );
  assert.doesNotMatch(adminPageSource, /path="qa"/);
  assert.doesNotMatch(adminPageSource, /path="column-policies"/);
});

test('Host management opens from Settings → Admin system and from the Dev menu: one guarded page, two addresses', async () => {
  // docs/app-modes.md — each menu has its own address, so only the row that was used is marked.
  const hostsPage = await readFile(new URL('../src/components/HostsPage.tsx', import.meta.url), 'utf8');
  const settingsMap = await readFile(new URL('../src/modes/settingsMap.ts', import.meta.url), 'utf8');
  const admin = settingsMap.slice(settingsMap.indexOf("area: 'admin'"));
  assert.match(admin, /permission: 'admin\.access'/);
  assert.match(admin, /key: 'hosts', path: '\/hosts'/);
  assert.doesNotMatch(sidebarSource, /label: translate\(["']HOSTS["']\)/);
  assert.match(appSource, /path="hosts" element=\{<HostsPage \/>\}/);
  assert.match(appSource, /path="dev\/hosts" element=\{<HostsPage \/>\}/);
  assert.match(hostsPage, /hasPermission\('admin.access'\)/);
  assert.match(hostsPage, /canManage \? \([\s\S]*<AgentManagerPage \/>/);
});

// P4c-4: AgentsPage 삭제 (Agent 테이블 없음) — agents 경로는 세션으로
// 리다이렉트되고, 런타임 콘솔은 AgentManagerPage 에 남는다.
test('P4c-4: agents surface is gone — nav has no AI Agents item, route redirects to sessions', () => {
  assert.doesNotMatch(sidebarSource, /label:\s*'AI Agents'/);
  assert.match(
    appSource,
    /path="agents\/\*" element=\{<GlobalRedirect to="sessions" \/>\}/,
  );
});

test('runtime console survives on AgentManagerPage without the agent list', () => {
  assert.match(agentManagerPageSource, /export function InstanceDetail/);
  assert.match(agentManagerPageSource, /<InstalledCliVersions/);
  assert.doesNotMatch(agentManagerPageSource, /AccountAgentRows|AgentStatusSummary|Without a live runtime/);
});
