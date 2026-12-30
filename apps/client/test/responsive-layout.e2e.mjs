// Geometry and input behavior in real Chromium; server/host responses are fixtures.
import { test, expect } from '@playwright/test';
import english from '../src/i18n/locales/en.json' with { type: 'json' };
import korean from '../src/i18n/locales/ko.json' with { type: 'json' };
const ui = key => english[key] ?? key;
const uiPattern = key => new RegExp(ui(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{\d+\\\}/g, '.*?'));
import { cliCatalog } from '../src/cli/catalog.ts';

const account = { id: 'responsive-account', name: 'Test account', relations: ['admin'] };
const host = { manager_id: 'responsive-host', instance_id: 'instance', name: 'Ralf', hostname: 'ralf.test', clis: ['codex'], cli_settings: {}, plugin_version: '1.0.0', last_seen_at: new Date().toISOString() };
const sessionPath = `/sessions/${host.manager_id}/codex/session-responsive`;
const title = '모바일에서도 긴 제목과 경로를 가진 세션으로 작업을 편하게 이어갑니다';
const cwd = '/repository/' + 'a-long-directory-name/'.repeat(8);
const commands = [{ name: 'review', description: 'Review the working tree', input_hint: 'optional focus' }, { name: 'a-very-long-command-name-for-testing', description: 'A long command description' }];
const live = { manager_id: host.manager_id, manager_name: host.name, cli: 'codex', session_id: 'session-responsive', title, cwd, status: 'ready', available_modes: [], current_mode: null, available_commands: commands,
  config_options: [
    // Categories as adapters report them (ACP): effort is `thought_level`; `access` is an extra option the header folds into its menu.
    ...[['access', 'Access', 'Full access', 'access'], ['mode', 'Mode', 'Default', 'mode'], ['model', 'Model', '6.1 Sol', 'model'], ['effort', 'Effort', 'Ultra', 'thought_level']].map(([config_id, name, value, category]) => ({ config_id, name, type: 'select', category, current_value: value, options: [{ value, name: value }] })),
    { config_id: 'fast', name: 'Fast mode', type: 'boolean', current_value: false },
  ], auth: { source: 'credential', credential_name: 'ChatGPT Pro', account_email: 'long-account-name@example.test' }, updated_at: new Date().toISOString() };
const events = Array.from({ length: 16 }, (_, i) => ({ id: `event-${i}`, seq: i + 1, type: i % 2 ? 'text' : 'user_prompt', turn_id: `turn-${i}`, created_at: live.updated_at, payload: { text: i % 2 ? '작업 내용을 확인했습니다.\n\n```ts\nconst example = "a very long line of code that should scroll within its own container";\n```' : '모바일 화면에서 세션 UI를 확인해 주세요.' } }));
const project = { id: 'responsive-project', account_id: account.id, name: 'Responsive project', repo_url: 'https://example.test/' + 'long-repository-name'.repeat(8), default_branch: 'main', enabled: true };
const ticket = { id: 'responsive-ticket', account_id: account.id, parent_id: null, title, status: 'todo', priority: 'medium', tags: ['ui'], project_id: project.id, position: 0, assignee: null, assignee_key: '', created_at: live.updated_at, updated_at: live.updated_at, description: '반응형 티켓 상세를 확인합니다.', depth: 0, channel_ids: [], comments: [], children: [], attachments: [], prerequisites: [], prerequisite_count: 0, on_done_action_ids: [], next_ticket_id: null, created_by: 'Test user', created_by_type: 'user', created_by_id: 'user-test', project: null };
const room = { id: 'responsive-room', account_id: account.id, type: 'group', name: 'Responsive chat', created_at: live.updated_at, participants: [{ id: 'p1', participant_type: 'user', participant_id: 'user-test', name: 'Test user' }], unread_count: 0, is_participant: true, can_remove_participants: true };
const mission = { id: 'mission', account_id: account.id, title, team_id: 'responsive-team', team_name: 'Responsive team', status: 'running', briefing: '반응형 미션 상세', completion_criteria: [], post_actions: [], acceptance_criteria: '', room_id: room.id, user_chat_mode: 'open', steps: [], events: [], graph_spec: null, step_timeout_minutes: 30, counts: { total: 0, done: 0, inFlight: 0, failed: 0, awaitingUser: 0, pending: 0 }, plan_version: 1, created_at: live.updated_at, started_at: live.updated_at };
const missionStep = { id: 'step-review', step_key: 'review', title: '모바일에서 단계 세션 보기', instructions: 'Check the responsive UI', acceptance_criteria: '', depends_on: [], assignee_name: 'Ralf', assignee_online: true, status: 'running', position: 0, plan_version: 1, room_id: room.id, result_summary: '', artifacts: [], attempt: 1, max_attempts: 2, workspace_folder: cwd, visit: 1, verdict: '', retry_policy: 'auto', recovery_reason: '', last_heartbeat_at: null, confirm_decision: null, activity: null };
const team = { id: 'responsive-team', account_id: account.id, name: 'Responsive team', enabled: true, members: [], orchestrator_spec: null };

async function fixture(page, { busy = false, withStep = false, ticketTitle = title, manyTags = false, missionOverrides = {}, roomOverrides = {}, roomRemovalError = false, canSendChat = true, locale = 'en' } = {}) {
  const errors = [];
  const prompts = [];
  const cancellations = [];
  const writes = [];
  let missionDetail = { ...mission, ...(withStep ? { steps: [missionStep], counts: { ...mission.counts, total: 1, inFlight: 1 } } : {}), ...missionOverrides };
  let roomDetail = { ...room, ...roomOverrides };
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ accountId, locale }) => {
    localStorage.setItem('awb.locale', locale);
    localStorage.setItem('auth_token', 'responsive-test-token');
    localStorage.setItem('currentAccountId', accountId);
    window.EventSource = class extends EventTarget { readyState = 1; close() { this.readyState = 2; } };
  }, { accountId: account.id, locale });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/api/, '');
    let body = [];
    if (['POST', 'PATCH', 'DELETE'].includes(req.method())) writes.push({ path, method: req.method(), input: req.postDataJSON(), accountId: req.headers()['x-account-id'] });
    if (path === '/auth/me') body = { id: 'user-test', name: 'Test user', email: 'test@example.test', role: 'admin', status: 'active', permissions: [], resolved_permissions: ['admin.access', 'admin.actions', 'agent_sessions.use', 'voice.use', ...(canSendChat ? ['chat.send'] : [])], accounts: [account] };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    // 아래의 `endsWith('counts')` 보다 먼저 와야 한다 — '/accounts' 도 'counts' 로 끝난다.
    else if (path === '/accounts') body = [account];
    else if (path === `/accounts/${account.id}`) body = account;
    // AWB memory: one host on a manager too old to sync, copying still off — the state right after a deploy.
    else if (path === `/accounts/${account.id}/memory`) body = {
      copying: { mode: 'off', project_ids: [] }, folders: [], review: { issues: 0, proposals: 0 },
      entries: [{ id: 'memory-entry', account_id: account.id, scope: 'shared', project_id: '', host_id: '', folder: '', name: 'reply-in-the-users-language-with-a-long-name', description: 'Answer in the language the user writes in, and keep the report short enough to read on a phone', hook: '', type: 'feedback', scope_reason: 'chosen', scope_detail: '', origin_host_id: '', origin_folder: '', source: 'user', source_host_id: '', content_at: null, updated_at: live.updated_at, created_at: live.updated_at, body_bytes: 40 }],
      hosts: [{ host_id: host.manager_id, name: host.name, online: true, support: 'unsupported', status: 'unsupported', error: '', synced_at: null, attempted_at: null, folders: [], other_dirs: [] }],
      limits: { description: 300, hook: 500, body_bytes: 65536, index_lines: 200, index_warn_lines: 170, index_bytes: 25000, index_warn_bytes: 23000, types: [] },
    };
    else if (path === `/accounts/${account.id}/memory/review`) body = { issues: [], proposals: [] };
    else if (path === `/accounts/${account.id}/memory/versions`) body = { versions: [] };
    else if (path === '/admin/agent-manager/instances') body = [{ instance_id: 'instance', host_id: host.manager_id, agent_id: host.manager_id, agent_name: host.name, hostname: host.hostname, account_id: account.id, mode: 'manager', cli: 'mixed', cli_adapters: ['codex'], pid: 123, plugin_version: '1.0.0', started_at: live.updated_at, last_seen_at: live.updated_at, working_dirs: [], agent_ids: [] }];
    else if (path === '/voice/config') body = { stt: { provider: 'openai', ready: true }, tts: { provider: 'openai', ready: true }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators: [] };
    else if (path === '/agent-sessions/hosts') body = [host];
    else if (path.endsWith('/prompt')) { prompts.push(req.postDataJSON()); body = { turn_id: 'sent', live: { ...live, status: 'busy' } }; }
    else if (path.startsWith('/agent-sessions/') && path.endsWith('/cancel')) { cancellations.push(path); body = { ok: true }; }
    else if (path.endsWith('/session-responsive')) body = { session: live, live: { ...live, status: busy ? 'busy' : 'ready' }, events };
    else if (path.endsWith('/sessions')) body = [live];
    else if (path.endsWith('/settings') && path.startsWith('/agent-sessions/')) body = { manager_id: host.manager_id, cli: 'codex', credential: null, candidates: [], default_config: {}, known_config_options: live.config_options };
    else if (path.endsWith('/models')) body = { models: ['6.1 Sol'], models_by_cli: { codex: ['6.1 Sol'] }, labels: {}, available_models_at: live.updated_at };
    else if (path === '/chat-rooms') body = [roomDetail];
    else if (path === '/chat-rooms/responsive-room') body = roomDetail;
    else if (req.method() === 'DELETE' && /^\/chat-rooms\/responsive-room\/participants\/(user|agent)\//.test(path)) {
      if (roomRemovalError) return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Not an active participant in this room' }) });
      const [, participantType, participantId] = path.match(/\/participants\/(user|agent)\/(.+)$/);
      roomDetail = { ...roomDetail, participants: roomDetail.participants.filter(p => p.participant_type !== participantType || p.participant_id !== decodeURIComponent(participantId)) };
      body = { ok: true };
    }
    else if (path.includes('/mention-candidates')) body = { users: [], agents: [] };
    else if (path.includes('/presence')) body = { viewers: [] };
    else if (path === '/tickets/responsive-ticket') body = { ...ticket, title: ticketTitle };
    else if (path === '/projects' || path.endsWith('/projects')) body = [project];
    else if (path === '/agent-templates/hosts') body = [{ id: host.manager_id, name: host.name }];
    else if (path === '/orchestration/missions/mission') {
      if (req.method() === 'PATCH') missionDetail = { ...missionDetail, ...req.postDataJSON() };
      body = missionDetail;
    }
    else if (/^\/orchestration\/missions\/mission\/(start|pause|resume|cancel|reopen|nudge)$/.test(path)) {
      const nextStatus = { start: 'running', pause: 'paused', resume: 'running', cancel: 'cancelled', reopen: 'running' }[path.split('/').pop()];
      if (nextStatus) missionDetail = { ...missionDetail, status: nextStatus };
      body = missionDetail;
    }
    else if (path === '/orchestration/steps/step-review/session') body = { step_id: missionStep.id, step_key: missionStep.step_key, room_id: room.id, items: [{ id: 'step-message', at: live.updated_at, kind: 'agent', sender_type: 'agent', sender_id: 'agent', sender_name: 'Ralf', text: 'Checking the mobile work area.' }], has_more: false, next_before_id: null };
    else if (path === '/orchestration/missions/mission/events') body = { events: [], has_more: false, next_cursor: null };
    else if (path === '/orchestration/teams') body = [team];
    else if (path === '/orchestration/missions') body = [{ id: 'mission', title, team_name: team.name, status: 'running', counts: { total: 4, done: 1, inFlight: 2, failed: 0, awaitingUser: 1 }, plan_version: 1, created_at: live.updated_at, started_at: live.updated_at, live_steps: [] }];
    else if (path === '/claude-backend-profiles' || path === '/admin/claude-backend-profiles') body = { profiles: [], default_profile_id: null };
    else if (path.endsWith('/tickets')) body = { tickets: [{ ...ticket, title: ticketTitle }], tags: manyTags ? Array.from({ length: 30 }, (_, i) => ({ tag: `mobile-layout-${i}`, count: 1 })) : [{ tag: 'ui', count: 1 }] };
    else if (path.includes('/unread') || path.endsWith('counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { errors, prompts, cancellations, writes };
}

async function expectFits(page) {
  const overflow = await page.evaluate(() => {
    return [document.documentElement, ...document.querySelectorAll('.awb-content, .awb-ticket-detail, .awb-session-transcript')].filter(Boolean).map(el => ({ width: el.clientWidth, scroll: el.scrollWidth }));
  });
  for (const el of overflow) expect(el.scroll, page.url()).toBeLessThanOrEqual(el.width + 1);
}

for (const size of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 667, height: 375 }, { width: 768, height: 1024 }]) {
  for (const locale of ['en', 'ko']) {
    test(`phone mission work area and menu in ${locale} at ${size.width}x${size.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      const f = await fixture(page, { withStep: true, locale, missionOverrides: { title: title.repeat(5), team_name: 'Team / '.repeat(20), orchestrator_name: 'Host / CLI / Model '.repeat(10) } });
      await page.goto('/missions/mission');
      const input = page.locator('.awb-chat-composer textarea');
      await expect(input).toBeVisible();
      await input.fill('작성 중인 대화');
      const header = page.locator('.awb-mission-header');
      expect((await header.boundingBox()).height).toBeLessThanOrEqual(90);
      const scroll = page.getByTestId('mission-conversation-scroll');
      const content = await page.locator('.awb-content').boundingBox();
      expect((await scroll.boundingBox()).y - content.y).toBeLessThanOrEqual(160);
      expect((await scroll.boundingBox()).height).toBeGreaterThanOrEqual(size.height < 400 ? 60 : size.height * 0.38);
      await expect(input).toBeInViewport();
      const menu = header.locator('.awb-session-menu-trigger');
      await menu.click();
      const panel = header.locator('.awb-session-menu-panel');
      await expect(panel).toContainText(title.repeat(5));
      const bounds = await panel.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(size.width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(size.height);
      // Settings and actions remain genuinely reachable even with long menu text.
      await panel.getByTestId('mission-user-chat-mode').selectOption('participants_only');
      await expect.poll(() => f.writes.some(w => w.path === '/orchestration/missions/mission' && w.input.user_chat_mode === 'participants_only')).toBe(true);
      await page.keyboard.press('Escape');
      await expect(input).toHaveValue('작성 중인 대화');
      await page.locator('[aria-controls="mission-steps"]').click();
      await page.getByTestId('rail-step-row').click();
      await expect(page.getByTestId('step-session')).toBeVisible();
      await expect(page.getByTestId('step-session-scroll')).toContainText('Checking the mobile work area.');
      expect((await page.getByTestId('step-session-scroll').boundingBox()).height).toBeGreaterThan(50);
      await page.screenshot({ path: testInfo.outputPath('mission-step.png') });
      await page.locator('.awb-step-heading button').click();
      await expect(page.getByTestId('mission-conversation-scroll')).toBeVisible();
      await expectFits(page);
      expect(f.errors).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath('mission-conversation.png') });
    });
  }
}

test('phone page menus expose host settings and chat actions without clipping', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const f = await fixture(page);
  await page.goto(`/sessions/${host.manager_id}`);
  const header = page.locator('.awb-page-header');
  await expect(header.locator('h1')).toHaveText('Ralf');
  expect((await header.locator('h1').boundingBox()).width).toBeGreaterThanOrEqual(64);
  await header.locator('.awb-session-menu-trigger').click();
  await header.getByRole('button', { name: 'Codex', exact: true }).click();
  await expect(page.getByRole('region', { name: ui('CLI settings'), exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: ui('Session credential'), exact: true })).toBeInViewport();
  await page.goto('/chat/responsive-room');
  await header.locator('.awb-session-menu-trigger').click();
  const menu = header.locator('.awb-session-menu-panel');
  await expect(menu.getByRole('button', { name: 'Leave room', exact: true })).toBeInViewport();
  await menu.getByRole('button', { name: 'Rename', exact: true }).click();
  await page.getByPlaceholder('Room name', { exact: true }).fill('새 이름');
  await expect(page.getByRole('button', { name: 'Rename Room', exact: true })).toBeInViewport();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await header.locator('.awb-session-menu-trigger').click();
  await menu.getByRole('button', { name: 'Add People', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(f.errors).toEqual([]);
});

const chatTeammate = { id: 'member-user', participant_type: 'user', participant_id: 'shared-id', name: 'Teammate' };
const chatReviewer = { id: 'member-agent', participant_type: 'agent', participant_id: 'shared-id', name: 'Ralf / Reviewer' };

for (const size of [{ width: 320, height: 568, locale: 'en' }, { width: 390, height: 844, locale: 'ko' }, { width: 1280, height: 900, locale: 'en' }]) {
  test(`chat participant removal, cancellation and live mentions in ${size.locale} at ${size.width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    const text = key => (size.locale === 'ko' ? korean : english)[key] ?? key;
    const participants = [...room.participants,
      ...Array.from({ length: 11 }, (_, i) => ({ id: `member-${i}`, participant_type: 'agent', participant_id: `rt-${i}`, name: `Host ${i} / ${'a-long-runtime-name-'.repeat(5)}` })),
      chatTeammate, chatReviewer];
    const f = await fixture(page, { locale: size.locale, roomOverrides: { account_id: 'room-owner-account', participants, open_join: true } });
    await page.goto('/chat/responsive-room');
    const input = page.locator('.awb-chat-composer textarea');
    await input.fill('@Reviewer');
    await expect(page.getByRole('option').filter({ hasText: chatReviewer.name })).toBeVisible();
    await input.fill('작성 중인 메시지');
    const roster = page.locator('.awb-chat-participants');
    expect((await roster.boundingBox()).height).toBeLessThanOrEqual(50);
    await roster.getByRole('button', { name: text('Manage participants'), exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('li')).toHaveCount(14);
    await expect(dialog.locator('li').filter({ hasText: 'Test user' }).getByRole('button')).toHaveCount(0);
    const removeRow = name => dialog.getByRole('button', { name: text('Remove {0} from this room').replace('{0}', name), exact: true });
    await removeRow(chatReviewer.name).scrollIntoViewIfNeeded();
    await expect(removeRow(chatReviewer.name)).toBeInViewport();
    expect((await removeRow(chatReviewer.name).boundingBox()).height).toBeGreaterThanOrEqual(44);
    await expectFits(page);
    await page.screenshot({ path: testInfo.outputPath('chat-participants.png') });
    await removeRow(chatReviewer.name).click();
    await expect(dialog).toContainText(text('Remove {0} from this room? Existing messages will be kept.').replace('{0}', chatReviewer.name));
    await dialog.getByRole('button', { name: text('Cancel'), exact: true }).click();
    expect(f.writes.filter(w => w.method === 'DELETE')).toEqual([]);
    await expect(dialog.locator('li')).toHaveCount(14);

    await removeRow(chatReviewer.name).click();
    await dialog.getByRole('button', { name: text('Remove participant'), exact: true }).click();
    await expect(dialog.locator('li')).toHaveCount(13);
    await expect(dialog.locator('li').filter({ hasText: chatReviewer.name })).toHaveCount(0);
    await expect(removeRow(chatTeammate.name)).toBeVisible();
    await expect(roster).toContainText('13');
    await removeRow(chatTeammate.name).click();
    await expect(dialog).toContainText(text('This room is open, so they can join again.'));
    await dialog.getByRole('button', { name: text('Remove participant'), exact: true }).click();
    await expect(dialog.locator('li')).toHaveCount(12);
    await dialog.getByRole('button', { name: text('Close'), exact: true }).click();
    await expect(input).toHaveValue('작성 중인 메시지');
    await expect(roster).toContainText('12');
    expect(f.writes.filter(w => w.method === 'DELETE').map(w => ({ path: w.path, accountId: w.accountId }))).toEqual([
      { path: '/chat-rooms/responsive-room/participants/agent/shared-id', accountId: 'room-owner-account' },
      { path: '/chat-rooms/responsive-room/participants/user/shared-id', accountId: 'room-owner-account' },
    ]);
    await input.fill('@Reviewer');
    await expect(page.getByRole('listbox')).toBeVisible();
    await expect(page.getByRole('option').filter({ hasText: chatReviewer.name })).toHaveCount(0);
    await expectFits(page);
    expect(f.errors).toEqual([]);
  });
}

test('chat participant removal failure keeps the participant and allows cancellation', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const f = await fixture(page, { roomOverrides: { participants: [...room.participants, chatReviewer] }, roomRemovalError: true });
  await page.goto('/chat/responsive-room');
  // The room menu is another entry point on phones.
  await page.locator('.awb-page-header .awb-session-menu-trigger').click();
  await page.locator('.awb-session-menu-panel').getByRole('button', { name: 'Manage participants', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: `Remove ${chatReviewer.name} from this room`, exact: true }).click();
  await dialog.getByRole('button', { name: 'Remove participant', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Not an active participant in this room');
  await expect(dialog.getByRole('button', { name: 'Remove participant', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog.locator('li')).toHaveCount(2);
  await expect(dialog).toContainText(chatReviewer.name);
  await expect(page.locator('.awb-chat-participants')).toContainText('2');
  expect(f.writes.filter(w => w.method === 'DELETE')).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

for (const access of ['managed', 'observer', 'no-send-permission']) {
  test(`chat participant list is read-only for ${access}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const f = await fixture(page, { canSendChat: access !== 'no-send-permission', roomOverrides: {
      participants: [...room.participants, chatReviewer], can_remove_participants: access === 'no-send-permission', is_participant: access !== 'observer',
      ...(access === 'managed' ? { orchestration_mission_id: 'mission' } : {}),
    } });
    await page.goto('/chat/responsive-room');
    await page.locator('.awb-chat-participants').getByRole('button', { name: 'Manage participants', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Participants in this room cannot be removed here.');
    await expect(dialog.locator('li')).toHaveCount(2);
    await expect(dialog.locator('li button')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    expect(f.writes.filter(w => w.method === 'DELETE')).toEqual([]);
    expect(f.errors).toEqual([]);
  });
}

test('phone mission primary action and menu retain lifecycle controls', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const f = await fixture(page, { missionOverrides: { status: 'draft' } });
  await page.goto('/missions/mission');
  const header = page.locator('.awb-mission-header');
  await header.getByRole('button', { name: 'Start', exact: true }).click();
  await header.getByRole('button', { name: 'Pause', exact: true }).click();
  await header.getByRole('button', { name: 'Resume', exact: true }).click();
  const menu = header.getByRole('button', { name: 'Mission menu', exact: true });
  await menu.click();
  await header.getByRole('button', { name: 'Nudge orchestrator', exact: true }).click();
  const nudge = page.getByRole('dialog', { name: 'Nudge the orchestrator', exact: true });
  await nudge.getByRole('textbox').fill('Check the mobile layout');
  await nudge.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(nudge).toBeHidden();
  await menu.click();
  await header.getByRole('button', { name: 'Cancel', exact: true }).click();
  const cancel = page.getByRole('dialog', { name: 'Cancel mission?', exact: true });
  await expect(cancel).toBeVisible();
  // Opening the menu action still requires the existing confirmation.
  expect(f.writes.some(w => w.path.endsWith('/cancel'))).toBe(false);
  await cancel.getByRole('button', { name: 'Cancel mission', exact: true }).click();
  await header.getByRole('button', { name: 'Reopen', exact: true }).click();
  await expect(header.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  for (const action of ['start', 'pause', 'resume', 'nudge', 'cancel', 'reopen']) {
    expect(f.writes.some(w => w.path === `/orchestration/missions/mission/${action}` && w.method === 'POST'), action).toBe(true);
  }
  expect(f.errors).toEqual([]);
});

test('phone memory and terminal menus keep secondary actions reachable', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const f = await fixture(page);
  const memory = { manager_id: host.manager_id, manager_name: host.name, hostname: host.hostname, platform: 'linux', generated_at: live.updated_at, project_dirs: [], content_budget_exhausted: false,
    clis: [{ cli: 'codex', label: 'Codex', summary: 'CLI memory', detected: true, homes: [{ id: 'operator', kind: 'operator', path: '/home/test/.codex', display_path: '~/.codex', exists: true }], files: [], dirs: [], settings: {} }] };
  const terminal = { manager_id: host.manager_id, manager_name: host.name, terminal_id: 'terminal-phone', shell: 'bash', shell_label: 'Bash', title: title.repeat(3), cwd, status: 'live', cols: 40, rows: 20, created_at: live.updated_at, updated_at: live.updated_at };
  await page.route('**/api/cli-memory/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(route.request().url().includes('/snapshot') ? memory : [{ ...host, supported: true }]) }));
  await page.route('**/api/terminals/**', route => {
    const path = new URL(route.request().url()).pathname;
    const body = path.endsWith('/terminal-phone') ? { terminal, data: '', seq: 1, truncated: false }
      : path.endsWith('/resize') ? terminal : path.endsWith('/hosts') ? [{ ...host, shells: [] }] : [terminal];
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`/memory/${host.manager_id}`);
  const header = page.locator('.awb-page-header');
  await expect(header.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
  expect((await header.boundingBox()).height).toBeLessThanOrEqual(90);
  await header.locator('.awb-session-menu-trigger').click();
  await header.getByRole('button', { name: 'Import', exact: true }).click();
  const importer = page.getByRole('dialog', { name: `Import memory into ${host.name}`, exact: true });
  await expect(importer).toBeVisible();
  await importer.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expectFits(page);
  await page.screenshot({ path: testInfo.outputPath('memory-host.png') });

  await page.goto(`/terminals/${host.manager_id}/${terminal.terminal_id}`);
  await expect(header.locator('h1')).toHaveText(terminal.title);
  expect((await header.boundingBox()).height).toBeLessThanOrEqual(90);
  const back = header.getByRole('button', { name: 'All terminals', exact: true });
  expect((await back.boundingBox()).width).toBeGreaterThanOrEqual(44);
  await header.locator('.awb-session-menu-trigger').click();
  await expect(header.locator('.awb-session-menu-panel')).toContainText(cwd);
  await header.getByRole('button', { name: 'Close', exact: true }).click();
  const closer = page.getByRole('dialog', { name: 'Close terminal?', exact: true });
  await expect(closer.getByRole('button', { name: 'Close terminal', exact: true })).toBeInViewport();
  await closer.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expectFits(page);
  await page.screenshot({ path: testInfo.outputPath('terminal.png') });
  await back.click();
  await expect(page).toHaveURL(`/terminals/${host.manager_id}`);
  expect(f.errors).toEqual([]);
});

test('phone mission pending decisions leave room for conversation and remain actionable', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const steps = Array.from({ length: 3 }, (_, i) => ({ ...missionStep, id: `confirm-${i}`, step_key: `confirm-${i}`, status: 'awaiting_user', title: `Review ${i + 1}`, instructions: 'Review this result carefully. '.repeat(12) }));
  const approvals = Array.from({ length: 3 }, (_, i) => ({ id: `approval-${i}`, status: 'pending', route: 'user', requester_name: 'Ralf', tool_name: 'Shell', description: 'Run the verification command. '.repeat(12), input: 'npm run build', can_allow_session: true, created_at: live.updated_at }));
  const f = await fixture(page, { missionOverrides: { steps, approvals, counts: { ...mission.counts, total: 3, awaitingUser: 3, awaitingApproval: 3 } } });
  await page.goto('/missions/mission');
  const scroll = page.getByTestId('mission-conversation-scroll');
  await expect(scroll).toBeVisible();
  expect((await scroll.boundingBox()).height).toBeGreaterThan(90);
  const summary = page.locator('.awb-mission-summary');
  expect((await summary.boundingBox()).height).toBeLessThanOrEqual(568 * 0.3);
  const confirm = page.getByTestId('confirm-card').last();
  await confirm.getByRole('textbox').fill('Ready to continue');
  await confirm.getByRole('button', { name: 'Pass', exact: true }).click();
  await expect.poll(() => f.writes.some(w => w.path === '/orchestration/steps/confirm-2/confirm' && w.input.verdict === 'pass')).toBe(true);
  const approval = page.getByTestId('approval-card').last();
  await approval.getByRole('textbox').fill('Need more detail');
  await approval.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect.poll(() => f.writes.some(w => w.path === '/orchestration/approvals/approval-2/decide' && w.input.decision === 'deny')).toBe(true);
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeInViewport();
  await expectFits(page);
  expect(f.errors).toEqual([]);
});

for (const width of [1280, 390]) {
  test(`Projects scroll the list and details independently at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const { errors } = await fixture(page);
    const projects = Array.from({ length: 30 }, (_, i) => ({ ...project, id: `p${i}`, name: `Project ${i}` }));
    await page.route('**/api/projects', route => route.fulfill({ json: projects }));
    await page.goto('/projects');
    const list = page.getByTestId('project-list');
    const search = page.getByRole('searchbox', { name: ui('프로젝트 검색') });
    const first = page.getByTestId('project-row-p0');
    const last = page.getByTestId('project-row-p29');
    const mobile = width === 390;
    const detail = mobile ? page.getByRole('dialog') : page.getByTestId('project-detail-scroll');
    const top = locator => locator.evaluate(el => el.scrollTop);
    await expect(first).toBeInViewport();
    if (mobile) await expect(page.getByTestId('project-detail-scroll')).toHaveCount(0);
    else await first.click();
    const searchBox = await search.boundingBox();
    await list.hover();
    await page.mouse.wheel(0, 3000);
    await expect(last).toBeInViewport();
    const listTop = await top(list);
    expect(listTop).toBeGreaterThan(0);
    expect(await search.boundingBox()).toEqual(searchBox);
    if (mobile) await last.click();
    await expect(detail).toBeInViewport();
    expect(await top(detail)).toBe(0);
    await detail.hover({ position: { x: 10, y: 20 } });
    await page.mouse.wheel(0, 2000);
    await expect.poll(() => top(detail)).toBeGreaterThan(0);
    await expect(page.getByTestId('project-form').getByRole('button', { name: ui('저장'), exact: true })).toBeInViewport();
    if (mobile) {
      await detail.getByRole('button', { name: ui('← 목록'), exact: true }).click();
      await expect(detail).toBeHidden();
    } else {
      await last.click();
      await expect(detail.getByRole('heading', { name: 'Project 29' })).toBeInViewport();
      expect(await top(detail)).toBe(0);
    }
    expect(await top(list)).toBe(listTop);
    expect(await search.boundingBox()).toEqual(searchBox);
    await expectFits(page);
    expect(errors).toEqual([]);
  });
}

test('reload retains selected menus, details and mission steps', async ({ page }) => {
  const f = await fixture(page, { withStep: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/projects');
  await page.getByTestId(`project-row-${project.id}`).click();
  await page.getByRole('tab', { name: ui('Host 폴더'), exact: true }).click();
  await expect(page).toHaveURL(/project=responsive-project&tab=folders/);
  await page.reload();
  await expect(page.getByRole('tab', { name: ui('Host 폴더'), exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('project-detail-panel')).toContainText(project.name);

  await page.goto('/missions/mission');
  await page.getByRole('button', { name: 'Brief', exact: true }).click();
  await expect(page).toHaveURL(/tab=brief/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Brief', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/missions/mission?step=step-review');
  await expect(page.getByRole('button', { name: 'Step session', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Step session', exact: true })).toBeVisible();

  await page.goto('/tickets?ticket=responsive-ticket');
  await page.getByRole('tab', { name: ui('기록'), exact: true }).click();
  await expect(page).toHaveURL(/ticket_tab=activity/);
  await page.reload();
  await expect(page.getByRole('tab', { name: ui('기록'), exact: true })).toHaveAttribute('aria-selected', 'true');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/hosts');
  await page.getByTestId('runtime-hosts-list').getByRole('button').first().click();
  await expect(page.getByRole('button', { name: ui('← Host 목록'), exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: ui('← Host 목록'), exact: true })).toBeVisible();
  expect(f.errors).toEqual([]);
});

test.describe('touch refresh', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test('pull reloads the current Skills tab through the shared app shell', async ({ page }) => {
    const f = await fixture(page);
    // The native Android app serves this same client; its bridge is not needed by this gesture.
    await page.goto('/skills');
    await page.getByRole('button', { name: /Proposals \(0\)/ }).click();
    await expect(page).toHaveURL(/tab=proposals/);
    await page.evaluate(() => { window.__beforePull = true; });
    const header = await page.locator('.awb-page-header h1').boundingBox();
    const client = await page.context().newCDPSession(page);
    const x = header.x + 20;
    const y = header.y + header.height / 2;
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let dy = 20; dy <= 200; dy += 20) {
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + dy }] });
    }
    await expect(page.locator('.awb-refresh-indicator')).toHaveText('↻Release to refresh');
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => page.evaluate(() => window.__beforePull)).toBeUndefined();
    await expect(page).toHaveURL(/tab=proposals/);
    await expect(page.getByRole('button', { name: /Proposals \(0\)/ })).toBeVisible();
    await expect(page.getByText(ui('No proposals.'), { exact: true })).toBeVisible();
    expect(f.errors).toEqual([]);
  });
});

for (const size of [{ width: 320, height: 568 }, { width: 360, height: 740 }, { width: 390, height: 844 }, { width: 430, height: 932 }, { width: 768, height: 1024 }, { width: 1024, height: 768 }, { width: 1100, height: 800 }, { width: 1101, height: 800 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }, { width: 667, height: 375 }]) {
  test(`session composer and transcript fit ${size.width}×${size.height}`, async ({ page }, testInfo) => {
    await page.setViewportSize(size);
    const f = await fixture(page, { busy: size.width === 320 });
    await page.goto(sessionPath);
    const input = page.getByRole('textbox', { name: 'Prompt', exact: true });
    await expect(input).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start conversation mode', exact: true })).toBeVisible();
    const box = await input.boundingBox();
    const content = await page.locator('.awb-content').boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(Math.min(280, content.width - 32));
    expect(box.height).toBeLessThanOrEqual(90);
    expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    await expectFits(page);
    const actions = page.locator('.awb-composer-actions');
    const cancel = actions.getByRole('button', { name: 'Cancel', exact: true });
    const send = actions.getByRole('button', { name: 'Send', exact: true });
    await expect(cancel).toBeInViewport();
    await expect(send).toBeInViewport();
    const cancelBox = await cancel.boundingBox();
    const sendBox = await send.boundingBox();
    expect(Math.abs(cancelBox.y - sendBox.y)).toBeLessThan(1);
    expect(sendBox.x - cancelBox.x - cancelBox.width).toBeLessThanOrEqual(9);
    if (size.width === 320) {
      await cancel.click();
      await expect.poll(() => f.cancellations.length).toBe(1);
    } else await expect(cancel).toBeDisabled();
    // Attach, camera, workspace files and commands share one + menu left of the prompt; the menu stays on screen.
    const add = page.getByRole('button', { name: 'Add to prompt', exact: true });
    await add.click();
    const menu = page.getByRole('menu', { name: 'Add to prompt' });
    await expect(menu.getByRole('menuitem')).toHaveText(['📎Attach images', '📷Take a photo', '📁Workspace files', '/Slash commands']);
    const menuBox = await menu.boundingBox();
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.y).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(size.width);
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(size.height);
    await expectFits(page);
    if ([390, 1440].includes(size.width)) await page.screenshot({ path: testInfo.outputPath('composer-menu.png') });
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(add).toBeFocused();
    await input.fill('/');
    await expect(page.getByRole('listbox', { name: 'Slash commands' })).toBeVisible();
    await expectFits(page);
    await input.fill('반응형 전송 확인');
    // 진행 중인 턴(320 폭)에서도 바로 보낸다 — 매니저가 그 턴에 넣는다.
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => f.prompts.length).toBe(1);
    expect(f.errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('session.png') });
  });
}

for (const width of [320, 768, 1440]) {
test(`main pages and new-session dialog fit width ${width}`, async ({ page }, testInfo) => {
  // About thirty page loads, each several times slower on a busy computer.
  test.setTimeout(240_000);
  await page.setViewportSize({ width, height: 800 });
  const f = await fixture(page);
  for (const route of ['/sessions', `/sessions/${host.manager_id}`, '/tickets', '/tickets?ticket=responsive-ticket', '/projects', '/projects?project=responsive-project', '/missions', '/missions/mission', '/teams', '/chat', '/chat/responsive-room', '/hosts', '/terminals', '/memory', '/skills', '/library', '/qa', '/security', '/schedules', '/actions', '/functions', '/resources', '/settings', '/settings/defaults', '/settings/users', '/settings/credentials', '/settings/channels', '/settings/api-keys', '/settings/claude-profiles']) {
    await page.goto(route);
    await expect(page.getByTestId('app-shell')).toBeVisible();
    await page.waitForTimeout(180);
    await expectFits(page);
    const header = page.locator('.awb-page-header, .awb-mission-header');
    if (await header.count()) {
      expect((await header.first().boundingBox()).height, route).toBeLessThanOrEqual(104);
      const heading = header.first().locator('h1');
      expect((await heading.boundingBox()).width, route).toBeGreaterThanOrEqual(64);
      for (const button of await header.first().locator('.awb-page-actions > button, .awb-session-menu-trigger').all()) {
        if (await button.isVisible()) await expect(button).toBeInViewport();
      }
    }
    if (route.includes('ticket=') && width < 1101) {
      const detail = await page.getByRole('region', { name: 'Ticket detail' }).boundingBox();
      expect(detail.width).toBe(width < 768 ? width : width - 288);
      await expect(page.getByRole('button', { name: 'Close ticket' })).toBeVisible();
    }
    if (route === '/missions/mission' || route === '/chat/responsive-room') {
      const input = page.getByRole('textbox', { name: 'Message', exact: true });
      await expect(input).toBeVisible();
      const rect = await input.boundingBox();
      expect(rect.width).toBeGreaterThanOrEqual(Math.min(280, width - 32));
      await input.fill('채팅과 미션에서도 넓게 입력합니다');
    }
    expect(f.errors, route).toEqual([]);
    // 쿼리의 `?`·`=` 가 파일명에 남으면 실패 시 upload-artifact 가 업로드 전체를 거부한다.
    await page.screenshot({ path: testInfo.outputPath(`${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}.png`) });
  }
  await page.goto('/sessions?new=1');
  const dialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  await expectFits(page);
});
}


test('mobile header keeps Mode/Model/Effort visible, folds the rest into the menu, and resizing preserves the draft', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await fixture(page);
  await page.goto(sessionPath);
  const input = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await input.fill('회전해도 작성 중인 내용은 유지합니다');
  // 매 턴 보는 설정은 토글 없이 헤더에 있다.
  for (const name of ['Mode', 'Model', 'Effort']) await expect(page.getByRole('combobox', { name, exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Model', exact: true }).selectOption('6.1 Sol');
  // 폴더 · 세션 정보 · 그 밖의 설정 · 동작은 햄버거 메뉴에 있다.
  await expect(page.getByText(cwd, { exact: true })).toBeHidden();
  const menu = page.getByRole('button', { name: 'Session menu', exact: true });
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  const panel = page.locator('.awb-session-menu-panel');
  await expect(panel.getByText(cwd, { exact: true })).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Access', exact: true })).toBeVisible();
  await expect(panel.getByRole('checkbox', { name: 'Fast mode', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: /Restart process/ })).toBeVisible();
  const panelBox = await panel.boundingBox();
  expect(panelBox.x).toBeGreaterThanOrEqual(0);
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(390);
  await expectFits(page);
  await page.screenshot({ path: testInfo.outputPath('session-menu-open.png') });
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  for (const size of [{ width: 667, height: 375 }, { width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await expect(input).toHaveValue('회전해도 작성 중인 내용은 유지합니다');
    await expect(page.getByRole('combobox', { name: 'Model', exact: true })).toBeVisible();
    // The shell changes between its phone and desktop layouts from a media-query listener after the
    // resize; measure again until that change has rendered.
    await expect(async () => {
      await expectFits(page);
      const box = await input.boundingBox();
      expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    }).toPass({ timeout: 5_000 });
  }
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(page.getByRole('dialog', { name: 'Navigation', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Navigation', exact: true })).toBeHidden();
  expect(f.errors).toEqual([]);
});

test('composer follows a keyboard-sized visual viewport without applying pinch zoom', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const viewport = new EventTarget();
    Object.assign(viewport, { height: 844, width: 390, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true });
    window.resizeVisualViewport = (height, scale = 1) => {
      Object.assign(viewport, { height, scale });
      viewport.dispatchEvent(new Event('resize'));
    };
  });
  await fixture(page);
  await page.goto(sessionPath);
  const input = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await input.fill('키보드가 열려도 입력창이 보입니다');
  await page.evaluate(() => window.resizeVisualViewport(390));
  await expect.poll(async () => (await page.getByTestId('app-shell').boundingBox()).height).toBe(390);
  const box = await input.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(390);
  await page.evaluate(() => window.resizeVisualViewport(195, 2));
  await expect.poll(async () => (await page.getByTestId('app-shell').boundingBox()).height).toBe(390);
  await page.evaluate(() => window.resizeVisualViewport(844));
  await expect.poll(async () => (await page.getByTestId('app-shell').boundingBox()).height).toBe(844);
  await page.goto('/missions/mission');
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await message.fill('미션에서도 입력을 이어갑니다');
  await page.evaluate(() => window.resizeVisualViewport(390));
  await expect.poll(async () => (await page.getByTestId('app-shell').boundingBox()).height).toBe(390);
  const send = page.locator('.awb-chat-composer').getByRole('button', { name: 'Send Message', exact: true });
  for (const element of [message, send]) {
    const bounds = await element.boundingBox();
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(390);
  }
  expect((await page.getByTestId('mission-conversation-scroll').boundingBox()).height).toBeGreaterThan(45);
  await page.getByRole('button', { name: 'Mission menu', exact: true }).click();
  const menuBox = await page.locator('.awb-mission-header .awb-session-menu-panel').boundingBox();
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape');
  await expect(message).toHaveValue('미션에서도 입력을 이어갑니다');
  await page.evaluate(() => window.resizeVisualViewport(844));
  await page.goto('/sessions?new=1');
  const dialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await expect(dialog).toBeVisible();
  await page.evaluate(() => window.resizeVisualViewport(390));
  await expect.poll(async () => { const rect = await dialog.boundingBox(); return rect.y >= 0 && rect.y + rect.height <= 390; }).toBe(true);
});


test('mobile ticket links open the editor and host details have a way back', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await fixture(page);
  await page.goto('/chat?ticket=responsive-ticket');
  const preview = page.getByRole('dialog', { name: 'Ticket details', exact: true });
  await expect(preview).toBeVisible();
  await preview.getByRole('button', { name: ui('티켓 열기'), exact: true }).click();
  await expect(page).toHaveURL(/\/tickets\?ticket=responsive-ticket$/);
  await expect(page.getByRole('region', { name: 'Ticket detail' })).toBeVisible();
  await expect(preview).toBeHidden();
  await page.getByRole('button', { name: 'Close ticket' }).click();
  await expect(page).toHaveURL(/\/tickets$/);
  await page.goto('/hosts');
  await page.getByTestId('runtime-hosts-list').getByRole('button').filter({ hasText: 'Ralf' }).click();
  await expect(page.getByRole('button', { name: ui('← Host 목록'), exact: true })).toBeVisible();
  await expectFits(page);
  await page.getByRole('button', { name: ui('← Host 목록'), exact: true }).click();
  await expect(page.getByTestId('runtime-hosts-list')).toBeVisible();
  expect(f.errors).toEqual([]);
});


for (const width of [320, 768]) {
  test(`mission step navigation preserves readable content at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const f = await fixture(page, { withStep: true });
    await page.goto('/missions/mission');
    const toggle = page.getByRole('button', { name: 'Steps (1)' });
    await toggle.click();
    const rail = page.getByTestId('mission-step-rail');
    await expect(rail).toBeVisible();
    const railBox = await rail.boundingBox();
    expect(railBox.width).toBeGreaterThanOrEqual(280);
    await page.getByTestId('rail-step-row').click();
    await expect(rail).toBeHidden();
    await expect(page.getByTestId('step-session')).toBeVisible();
    await expectFits(page);
    await page.getByRole('button', { name: 'Back to mission', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
    expect(f.errors).toEqual([]);
  });
}


for (const size of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 667, height: 375 }, { width: 1440, height: 900 }]) {
  test(`ticket toolbar keeps content visible and settings usable at ${size.width}×${size.height}`, async ({ page }, testInfo) => {
    await page.setViewportSize(size);
    const longTitle = title.repeat(5);
    const f = await fixture(page, { manyTags: true, ticketTitle: longTitle });
    await page.goto('/tickets');
    const toolbar = page.getByTestId('ticket-filter-bar');
    await expect(toolbar).toBeVisible();
    expect((await toolbar.boundingBox()).height).toBeLessThanOrEqual(120);
    // The project is the screen's scope: a picker in the toolbar, not one of the filters in the dialog.
    const projectPicker = toolbar.getByRole('combobox', { name: ui('프로젝트'), exact: true });
    await expect(projectPicker).toBeVisible();
    await projectPicker.selectOption(project.id);
    await expect(page).toHaveURL(/project=responsive-project/);
    const search = page.getByRole('searchbox', { name: ui('티켓 검색') });
    await search.fill('mobile');
    await expect(page).toHaveURL(/q=mobile/);
    const trigger = page.getByRole('button', { name: ui('티켓 필터 및 보기'), exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: ui('티켓 필터 및 보기'), exact: true });
    await expect(dialog).toBeVisible();
    const bounds = await dialog.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(size.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(size.height);
    await dialog.getByRole('button', { name: 'To Do', exact: true }).click();
    await dialog.getByRole('button', { name: 'List', exact: true }).click();
    await dialog.getByRole('button', { name: uiPattern('+{0}개 더') }).click();
    await dialog.getByRole('button', { name: /#mobile-layout-29/ }).click();
    await expect(page).toHaveURL(/status=todo/);
    await expect(page).toHaveURL(/project=responsive-project/);
    await expect(page).toHaveURL(/tags=mobile-layout-29/);
    await dialog.getByRole('button', { name: ui('결과 보기'), exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(search).toHaveValue('mobile');
    await expect(toolbar.locator('.awb-tickets-filter-summary')).toContainText('To Do');
    expect((await toolbar.boundingBox()).height).toBeLessThanOrEqual(155);
    await expectFits(page);
    await page.screenshot({ path: testInfo.outputPath('ticket-toolbar.png') });
    await trigger.click();
    await expect(dialog.getByRole('button', { name: 'List', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('button', { name: ui('필터 지우기') }).click();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/tickets\?project=responsive-project$/, { message: 'clearing filters keeps the project' });
    await expect(search).toHaveValue('');

    await page.goto('/tickets?ticket=responsive-ticket');
    await page.getByRole('tab', { name: new RegExp('^' + ui('대화')) }).click();
    expect((await page.locator('.awb-ticket-header').boundingBox()).height).toBeLessThanOrEqual(100);
    const content = await page.locator('.awb-ticket-content').boundingBox();
    expect(content.height).toBeGreaterThan(size.height * 0.45);
    const menu = page.getByRole('button', { name: 'Ticket menu', exact: true });
    await menu.click();
    await expect(page.locator('.awb-session-menu-panel')).toContainText(longTitle);
    const menuBounds = await page.locator('.awb-session-menu-panel').boundingBox();
    expect(menuBounds.x).toBeGreaterThanOrEqual(0);
    expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(size.width);
    expect(menuBounds.y + menuBounds.height).toBeLessThanOrEqual(size.height);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('button', { name: 'Close ticket' })).toBeVisible();
    await page.getByRole('tab', { name: ui('개요'), exact: true }).click();
    const titleInput = page.getByRole('textbox', { name: ui('제목'), exact: true });
    await titleInput.fill('수정 중인 제목');
    await page.getByRole('tab', { name: new RegExp('^' + ui('대화')) }).click();
    await page.setViewportSize({ width: size.width, height: size.height + 50 });
    await page.getByRole('tab', { name: ui('개요'), exact: true }).click();
    await expect(titleInput).toHaveValue('수정 중인 제목');
    expect(f.errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('ticket-detail.png') });
  });
}

for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 800], [390, 844]]) {
  test(`Reports keep navigation visible and scroll only the selected pane at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const { errors } = await fixture(page, { locale: 'ko' });
    const topic = {
      id: 'news', name: title, owner: { id: 'user-test', name: 'Test user' }, account_id: account.id, access: 'owner',
      agent_runtime: { manager_agent_id: host.manager_id, cli: 'codex', label: 'Writer' },
      schedule: { kind: 'daily', time: '07:00', timezone: 'Asia/Seoul' }, enabled: true,
      last_status: 'running', last_report_id: 'running', instructions: 'Research',
    };
    const reports = Array.from({ length: 30 }, (_, i) => ({
      id: 'report-' + i, title: title + ' ' + i, status: 'succeeded', created_at: live.updated_at,
    }));
    await page.route('**/api/reports/**', route => {
      const path = new URL(route.request().url()).pathname;
      const row = reports.find(r => path.endsWith('/' + r.id));
      const json = row ? { ...row, body: (title + '\n\n').repeat(70) }
        : path.endsWith('/reports') ? { reports, has_more: false }
        : path.endsWith('/topics') ? { topics: [topic] } : topic;
      return route.fulfill({ json });
    });
    await page.goto('/assistant/reports');
    const body = page.locator('.ui-page-body');
    const outer = page.locator('.awb-content');
    await page.getByTestId('reports-own').locator('a').waitFor();
    expect((await body.boundingBox()).width).toBe((await outer.boundingBox()).width);
    await page.getByTestId('reports-own').locator('a').click();
    const list = page.locator('.rp-list-pane');
    const reader = page.locator('.rp-reader');
    const mobile = width <= 900;
    await expect(list).toBeInViewport();
    if (mobile) await expect(reader).toBeHidden();
    const tabs = page.locator('.rp-tabs');
    const top = await tabs.boundingBox();
    const items = page.locator('.rp-list-item');
    await items.nth(20).click();
    await expect(reader.locator('.rp-reader-title')).toHaveText(reports[20].title);
    await expect(reader.locator('.awb-markdown')).toBeVisible();
    if (mobile) await expect(list).toBeHidden();
    const bottom = await reader.evaluate(el => el.getBoundingClientRect().bottom);
    expect(bottom).toBeGreaterThan(height - 26);
    expect(bottom).toBeLessThanOrEqual(height);
    await reader.evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect(await reader.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expect(page.locator('.rp-listen-start')).toBeInViewport();
    const bar = await page.locator('.rp-listen').boundingBox();
    expect(Math.abs(bar.y - (await reader.boundingBox()).y)).toBeLessThan(1);
    expect(await outer.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    expect(await tabs.boundingBox()).toEqual(top);
    await expect(page.locator('.ui-page-actions .rp-danger')).toBeInViewport();
    if (mobile) {
      await page.locator('.rp-back').click();
      await expect(list).toBeVisible();
      await expect(reader).toBeHidden();
    }
    expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await items.nth(21).click();
    await expect(reader.locator('.rp-reader-title')).toHaveText(reports[21].title);
    expect(await reader.evaluate(el => el.scrollTop)).toBe(0);
    if (mobile) {
      await page.goBack();
      await expect(list).toBeVisible();
      await page.setViewportSize({ width, height: height - 100 });
    }
    await tabs.getByRole('tab').nth(1).click();
    await page.locator('.rp-form-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(page.locator('.rp-actions [type=submit]')).toBeInViewport({ ratio: 1 });
    await expect(tabs).toBeInViewport();
    expect(await outer.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    await expectFits(page);
    expect(errors).toEqual([]);
  });
}
