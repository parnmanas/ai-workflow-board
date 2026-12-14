import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [sidebarSource, appSource, appLayoutSource, chatPageSource, registrySource, settingsMapSource] = await Promise.all([
  readFile(new URL('../src/components/Sidebar.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/App.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/AppLayout.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/chat/ChatPage.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/modes/registry.ts', import.meta.url), 'utf8'),
  readFile(new URL('../src/modes/settingsMap.ts', import.meta.url), 'utf8'),
]);

test('sidebar shows the current workspace menu first, then the common part (operators, voice, chat), docs and settings', () => {
  // docs/app-modes.md "프레임" — the workspace menu comes from src/modes/registry.ts; the rest is the same in every workspace.
  assert.match(sidebarSource, /const workspaceItems = workspace\.nav\.filter\(\(item\) => navItemVisible\(item, hasPermission\)\)/);
  const order = [
    '<section aria-labelledby="sidebar-workspace"',
    '<section aria-labelledby="sidebar-sessions-heading"',
    'id="sidebar-common"',
    "controls: 'sidebar-operators-list'",
    "key: 'voice-assistant'",
    '<section aria-labelledby="sidebar-chat-heading"',
    '<section aria-labelledby="sidebar-docs"',
    '<section aria-labelledby="sidebar-settings"',
  ];
  let previous = -1;
  for (const marker of order) {
    const index = sidebarSource.indexOf(marker);
    assert.ok(index > previous, `${marker} should follow the previous sidebar part`);
    previous = index;
  }
  // Sessions belong to Dev; the list is not repeated in every workspace.
  assert.match(sidebarSource, /workspace\.id === 'dev' && canUseSessions && \(\s*<section aria-labelledby="sidebar-sessions-heading"/);
  // The old fixed categories are gone — the switcher chooses the menu.
  for (const gone of ["title: 'Work'", "title: 'Automation'", "title: 'Knowledge'", "title: 'Quality'", 'featureSections']) {
    assert.ok(!sidebarSource.includes(gone), `${gone} is no longer a sidebar category`);
  }
});

test('OPERATORS is a common menu row with the registered operators nested under it', () => {
  // 섹션 머리(SESSIONS · CHAT 과 같은 모양)로 두면 그 아래 오는 줄까지 operator 묶음처럼 보였다.
  assert.ok(!sidebarSource.includes('sidebar-operators-heading'), 'OPERATORS is not a section header');
  const operatorsRow = sidebarSource.indexOf("controls: 'sidebar-operators-list'");
  const operatorsList = sidebarSource.indexOf('id="sidebar-operators-list"');
  const voiceRow = sidebarSource.indexOf("key: 'voice-assistant'");
  assert.ok(operatorsRow > 0 && operatorsRow < operatorsList && operatorsList < voiceRow, 'OPERATORS row, its list, then Voice assistant');
  assert.match(sidebarSource.slice(operatorsList, voiceRow), /\}, true\);/, 'each operator renders as a nested row');
  assert.match(sidebarSource, /collapsedGroups\.operators/, 'the list folds like the WORK lists and the fold is saved with them');
  // HOSTS moved to Settings → Admin system → Host management.
  assert.match(settingsMapSource, /key: 'hosts', path: '\/hosts', title: \(\) => t\('Host management'\)/);
});

test('the sidebar looks alike everywhere: Operators and Chat are the same kind of row, folds sit at the right end, nested rows show initials', () => {
  // Chat used to be a section header (▼ CHAT +) under COMMON while Operators was a row — two looks for two lists.
  assert.match(sidebarSource, /labelId: 'sidebar-chat-heading'/, 'Chat is a group row like Operators');
  assert.ok(!sidebarSource.includes("translate('OPERATORS')"), 'row labels are in sentence case');
  // One fold toggle for headers, group rows and host rows — no tiny chevron in front of a header label
  // (the session tree's folder rows keep their tree chevron).
  assert.doesNotMatch(sidebarSource, /style=\{sectionFoldButtonStyle\}\s*>\s*<span aria-hidden/);
  assert.ok((sidebarSource.match(/renderGroupRow\(\{/g) || []).length >= 5, 'Teams/Missions, hosts, Operators, Chat and Settings groups are one kind of row');
  assert.match(sidebarSource.slice(sidebarSource.indexOf('const renderGroupRow')), /^[\s\S]*?\{renderFoldButton\(row\.expanded, row\.onToggle\)\}/, 'group rows end with the shared fold');
  // Header labels start at the same place: no icon in front of the workspace name.
  assert.match(sidebarSource, /<span id="sidebar-workspace">\{workspace\.title\(\)\}<\/span>/);
  // Operators, chat rooms, teams and missions all show the item's own initials in the same tile.
  assert.match(sidebarSource, /icon: nameInitials\(op\.name\)/);
  assert.match(sidebarSource, /nameInitials\(roomDisplayName\(room\)\)/);
  assert.match(sidebarSource, /icon: nameInitials\(child\.label\)/);
  assert.doesNotMatch(sidebarSource, /borderRadius: '50%'/, 'no round tiles next to square ones');
  // Colour emoji are drawn monochrome in tiles.
  assert.match(sidebarSource, /function TileGlyph/);
});

test('sidebar nav is a single scroll container (no nested chat-room scroll area) with canonical room paths', () => {
  // 이중 스크롤 제거(티켓 0f3a0ec9) — Chat 방 목록은 더 이상 자체 maxHeight/overflowY 를
  // 갖지 않는다. <nav> 하나가 Chat 섹션 + Work/Automation/... 섹션을 함께 스크롤한다.
  assert.doesNotMatch(sidebarSource, /maxHeight:\s*220/);
  assert.match(sidebarSource, /aria-label=\{translate\(["\x27]Primary navigation["\x27]\)\}[\s\S]*?overflowY:\s*'auto'/);
  assert.match(sidebarSource, /const roomPath = `\$\{basePath\}\/chat\/\$\{room\.id\}`/);
  assert.match(sidebarSource, /aria-label=\{translate\(["\x27]New chat["\x27]\)\}/);
  assert.match(sidebarSource, /`\$\{basePath\}\/chat\?new=1`/);
  assert.match(appSource, /path="chat\/:roomId" element=\{<ChatPage \/>\}/);
  assert.match(chatPageSource, /navigate\(`\/chat\/\$\{roomId\}`/);
});

test('sidebar chat rooms paginate 5-at-a-time with a load-more/collapse toggle', () => {
  // 점진적 표시(티켓 0f3a0ec9) — 기본 5개, "더보기" 클릭마다 10개씩, 활성 방은
  // 강제 포함. 순수 로직 자체는 sidebar-rooms-paging.test.mjs 가 직접 검증한다.
  assert.match(sidebarSource, /displayRooms\.map/);
  assert.match(sidebarSource, /paginateSidebarRooms/);
  assert.match(sidebarSource, /handleToggleRoomsPager/);
  assert.match(sidebarSource, /aria-expanded=\{hiddenRooms\.length === 0\}/);
});

test('the main chat surface does not duplicate the sidebar room list', () => {
  assert.doesNotMatch(chatPageSource, /import ChatRoomListPanel/);
  assert.doesNotMatch(chatPageSource, /<ChatRoomListPanel/);
  assert.match(chatPageSource, /<ChatRoomView/);
});

test('settings remain one click away and own canonical nested routes', () => {
  // Common settings are grouped in src/modes/settingsMap.ts and rendered by the sidebar and the hubs.
  assert.match(sidebarSource, /visibleSettingsGroups\(hasPermission\)/);
  for (const segment of [
    'defaults',
    'users',
    'credentials',
    'channels',
    'api-keys',
    'claude-profiles',
    'password-manager',
    'mcp',
  ]) {
    assert.match(settingsMapSource, new RegExp(`path: '/settings/${segment}'`));
    assert.match(appSource, new RegExp(`path="settings/${segment}"`));
  }
  for (const hub of ['security', 'connections', 'admin']) {
    assert.match(settingsMapSource, new RegExp(`path: '/settings/${hub}'`));
    assert.match(appSource, new RegExp(`path="settings/${hub}" element=\\{<SettingsOverviewPage area="${hub}" />\\}`));
  }

  assert.match(settingsMapSource, /title: \(\) => t\(["\x27]User Administration["\x27]\)/);
  assert.match(settingsMapSource, /title: \(\) => t\(["\x27]System Settings["\x27]\)/);
  // The admin group is admin-only as a whole; each screen still checks its own permission.
  assert.match(settingsMapSource, /area: 'admin',[\s\S]*?permission: 'admin\.access'/);

  // Account roles 는 보드와 함께 없어졌다(docs/tickets.md) — 메뉴도 라우트도 없다.
  assert.doesNotMatch(settingsMapSource, /settings\/roles/);
  assert.doesNotMatch(appSource, /path="settings\/roles"/);
  assert.doesNotMatch(appSource, /AccountRolesPage/);
});

test('desktop always keeps the primary sidebar visible', () => {
  assert.match(appLayoutSource, /const drawerMode = isMobile;/);
  assert.doesNotMatch(appLayoutSource, /const drawerMode = isMobile \|\| mode === 'chat'/);
});

test('WORK 은 Tickets / Teams / Orchestrations 를 독립 라우트로 갖고 예전 경로는 리다이렉트로 남는다', () => {
  // 티켓 03ca8b5b — Teams 가 Orchestrations 하위에서 WORK 최상위로 승격됐다.
  // 렌더 계약은 sidebar-work-hierarchy.test.mjs 가 실제 마운트로 검증하고,
  // 여기서는 라우트 "등록" 자체(그 테스트가 볼 수 없는 부분)를 고정한다.
  assert.match(appSource, /path="teams" element=\{<OrchestrationTeamsPage \/>\}/);
  assert.match(appSource, /path="missions" element=\{<OrchestrationPage \/>\}/);
  assert.match(appSource, /path="orchestration\/\*" element=\{<LegacyPathRedirect \/>\}/);
  assert.match(appSource, /path="missions\/:missionId" element=\{<MissionDetailPage \/>\}/);

  // 사이드바에는 단수 'Orchestration' 라벨이 남지 않는다.
  assert.doesNotMatch(sidebarSource, /label: 'Orchestration'/);
});

test('보드가 없어졌다: /tickets · /projects 라우트가 있고 예전 /boards/* 는 Tickets 로 리다이렉트된다', () => {
  // docs/tickets.md — 계정 티켓 풀 하나 + 저장소는 Projects.
  assert.match(appSource, /path="tickets" element=\{<TicketsPage \/>\}/);
  assert.match(appSource, /path="projects" element=\{<ProjectsPage \/>\}/);
  assert.match(appSource, /path="boards\/\*" element=\{<LegacyBoardsRedirect \/>\}/);
  for (const gone of ['BoardsIndexPage', 'BoardSettingsPage', 'BoardArchivePage', 'BoardFeaturesPage', 'BenchmarkLeaderboardPage', 'prompt-templates']) {
    assert.doesNotMatch(appSource, new RegExp(gone), `${gone} 라우트가 남아 있다`);
  }
  // 메뉴: Projects 는 Dev 작업 공간에 있고, Prompt Templates 는 없다.
  assert.match(registrySource, /key: 'projects', path: '\/projects'/);
  assert.doesNotMatch(sidebarSource, /Prompt Templates/);
  // 계정를 바꿀 때 섹션이 없으면 기본 랜딩(sessions)으로 간다 — 'boards' 가 아니다.
  assert.doesNotMatch(appLayoutSource, /\/boards/);
});

test('Business groups company workflows and Marketing while preserving permissions and existing routes', () => {
  // docs/marketing.md — 캠페인 운영(marketing.manage) 또는 지출 승인(marketing.approve_spend) 중 하나면 행을 그린다.
  assert.match(sidebarSource, /hasPermission\('marketing\.manage'\) \|\| hasPermission\('marketing\.approve_spend'\)/);
  const business = registrySource.indexOf("id: 'business',");
  const inventory = registrySource.indexOf("id: 'inventory',");
  assert.ok(business > 0 && business < inventory);
  const section = registrySource.slice(business, inventory);
  assert.match(section, /anyPermission: \['business\.manage', 'marketing\.manage', 'marketing\.approve_spend'\]/, 'the workspace is offered only with a business or marketing permission');
  assert.ok(appSource.includes('path="business/home"'));
  assert.match(section, /path: '\/business\/home',[^\n]*anyPermission: \['business\.manage', 'marketing\.manage', 'marketing\.approve_spend'\]/);
  for (const path of ['business/operations', 'business/mail', 'business/cashbook', 'business/trademarks', 'business/connectors', 'business']) {
    assert.ok(appSource.includes(`path="${path}"`));
    assert.match(section, new RegExp(`path: '/${path}',[^\\n]*anyPermission: \\['business\\.manage'\\]`), `${path} is in the Business menu, only with business.manage`);
  }
  assert.match(section, /key: 'marketing', path: '\/marketing',[^\n]*anyPermission: \['marketing\.manage', 'marketing\.approve_spend'\]/, '권한이 없으면 행 자체를 그리지 않는다');
  assert.ok(appSource.includes('element={<BusinessLayout />}'));
  // 회사 선택이 끝난 뒤 메뉴와 승인 배지에 같은 회사 ID를 전달한다.
  assert.match(sidebarSource, /<CompanyPicker sidebar\b/);
  assert.match(sidebarSource, /companyPath\(item\.path, company\?\.id\)/);
  assert.match(sidebarSource, /useMarketingInbox\(canUseMarketing && workspace\.id === 'business' && !pendingSelection, company\?\.id\)/);
  assert.match(sidebarSource, /badgeLabel: translate\(["\x27]승인 대기 \{0\}건["\x27], \{ 0: marketingPending \}\)/);
  assert.match(appSource, /path="marketing" element=\{<MarketingPage \/>\}/);
  assert.match(appSource, /path="marketing\/contacts" element=\{<MarketingContactsPage \/>\}/);
  assert.match(appSource, /path="marketing\/:campaignId" element=\{<MarketingCampaignPage \/>\}/);
  assert.match(appSource, /lazy\(\(\) => import\('\.\/components\/marketing\/MarketingPage'\)\)/, '라우트 단위로 지연 로드한다');
});

test('Inventory is a released workspace between Business and Automation; its menu rows are the /inventory pages', () => {
  // docs/inventory.md "화면 연결", docs/app-modes.md "물품 관리 연결" — 메뉴 행은 레지스트리의 inventory nav 에 있다.
  const business = registrySource.indexOf("id: 'business',");
  const inventory = registrySource.indexOf("id: 'inventory',");
  const automation = registrySource.indexOf("id: 'automation',");
  assert.ok(business < inventory && inventory < automation, 'Inventory follows Business and precedes Automation');
  const section = registrySource.slice(inventory, automation);
  assert.match(section, /released: true/);
  for (const path of ['/inventory', '/inventory/locations', '/inventory/reservations', '/inventory/history', '/inventory/export']) {
    assert.match(section, new RegExp(`path: '${path}', label: \\(\\) => t\\(`), `${path} is a menu row with a translated label`);
  }
  assert.doesNotMatch(section, /anyPermission/, 'reading needs only account access');
  assert.match(registrySource, /\{ path: 'inventory\/\*', cls: ws\('inventory'\) \}/);
  assert.doesNotMatch(sidebarSource, /inventoryNav|title: 'Inventory'/, 'the sidebar draws the registry menu, not its own section');
  assert.match(appSource, /path="inventory\/\*" element=\{<InventoryApp \/>\}/);
  assert.match(appSource, /lazy\(\(\) => import\('\.\/inventory\/InventoryApp'\)\)/, '라우트 단위로 지연 로드한다');
});

test('every foldable row does one thing when clicked: fold and unfold (screens open from the rows under it)', () => {
  // Some rows used to fold, some opened a list screen (Teams, Missions, Chat, hosts) and the Settings groups
  // opened a hub that only said "pick a menu below". docs/app-modes.md "사이드바".
  const helper = sidebarSource.slice(sidebarSource.indexOf('const renderGroupRow'), sidebarSource.indexOf('// WORK — 맨 위 Tickets'));
  assert.match(helper, /onClick=\{row\.onToggle\}\s+aria-expanded=\{row\.expanded\}/, 'the whole row is the accessible fold toggle');
  assert.doesNotMatch(helper, /handleNavClick/, 'a group row never navigates');
  assert.doesNotMatch(sidebarSource, /handleNavClick\(group\.path\)/, 'Settings and work group rows do not open hubs or lists');
  // The fold arrow mirrors the row for the pointer; it is not a second tab stop.
  const fold = sidebarSource.slice(sidebarSource.indexOf('const renderFoldButton'), sidebarSource.indexOf('/** "+" next to a header'));
  assert.match(fold, /tabIndex=\{-1\}\s+aria-hidden="true"/);
  // The list screens a row used to open are its first row.
  assert.match(sidebarSource, /label: group\.key === 'teams' \? translate\('All teams'\) : translate\('All missions'\)/);
  assert.match(sidebarSource, /key: 'chat-all',[\s\S]{0,120}label: translate\('All chats'\)/);
  assert.match(sidebarSource, /\{translate\('All sessions'\)\}/);
  // Section headers fold from their label too.
  assert.match(sidebarSource, /onClick=\{\(\) => setSessionsCollapsed\(\(v\) => !v\)\}\s+style=\{sectionFoldButtonStyle\}/);
  assert.match(sidebarSource, /onClick=\{\(\) => toggleSection\('settings'\)\}\s+style=\{sectionFoldButtonStyle\}/);
});
