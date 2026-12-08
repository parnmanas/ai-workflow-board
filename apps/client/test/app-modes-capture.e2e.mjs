// Review screenshots for docs/app-modes.md (not part of the default e2e list).
// The same file runs against main (before) and this branch (after) with the
// same fixture, so the PNGs compare like for like.
//
// CAPTURE_OUT=<dir> CAPTURE_PREFIX=before|after PLAYWRIGHT_TEST_MATCH=app-modes-capture.e2e.mjs \
//   npx playwright test --config test/playwright.config.mjs
import { test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cliCatalog } from '../src/cli/catalog.ts';

const OUT = process.env.CAPTURE_OUT || join(process.cwd(), 'capture');
const PREFIX = process.env.CAPTURE_PREFIX || 'after';
mkdirSync(OUT, { recursive: true });

const now = Date.now();
const ago = (min) => new Date(now - min * 60000).toISOString();
const ahead = (min) => new Date(now + min * 60000).toISOString();
const day = (d) => new Date(now + d * 86400000).toISOString().slice(0, 10);

const account = { id: 'acct-main', name: 'Studio', owner_user_id: 'u-owner' };
const host = { manager_id: 'host-dev', instance_id: 'i1', hostname: 'build-box', name: 'build-box', clis: ['codex', 'claude'], last_seen_at: ago(1) };
const session = {
  manager_id: host.manager_id, manager_name: 'build-box', cli: 'codex', session_id: 'sess-login', title: 'Fix Android login crash', cwd: '/work/mobile-app',
  status: 'ready', available_modes: [], current_mode: null, config_options: [], available_commands: [], pending_permissions: [], pending_elicitations: [], updated_at: ago(3),
};
const session2 = { ...session, session_id: 'sess-api', title: 'API pagination cleanup', cwd: '/work/api', updated_at: ago(40) };
const events = [
  { id: 'e1', seq: 1, type: 'user_prompt', turn_id: 't1', payload: { text: 'The login button crashes on Android 14. Find the cause and fix it.' }, created_at: ago(9) },
  { id: 'e2', seq: 2, type: 'tool_call', turn_id: 't1', payload: { tool_call_id: 'c1', title: 'rg "onLoginClick" app/src', status: 'completed' }, created_at: ago(8) },
  { id: 'e3', seq: 3, type: 'text', turn_id: 't1', payload: { text: 'The crash comes from `LoginActivity.onLoginClick`: the credential manager callback runs after the activity is destroyed.\n\n```kotlin\nif (isFinishing || isDestroyed) return\n```\n\nI added the guard and a regression test.' }, created_at: ago(7) },
  { id: 'e4', seq: 4, type: 'turn', turn_id: 't1', payload: { phase: 'finished', stop_reason: 'end_turn' }, created_at: ago(7) },
];
const company = { id: 'co-acme', name: 'Acme Robotics Inc.', account_id: account.id, entity_type: 'C-Corp', country: 'US', jurisdiction: 'DE', description: '', campaign_ids: [], service_choices: {}, revision: 4 };
const tasks = [
  { id: 'bt1', company_id: company.id, account_id: account.id, title: 'Vendor quote for 200 motors', stage: 'payments', status: 'waiting', description: '', notes: '', owner: 'Mina', due_on: day(1), depends_on: [], blocked_by: [], ticket_id: null, ticket: null, position: 0 },
  { id: 'bt2', company_id: company.id, account_id: account.id, title: 'Q4 sales tax filing', stage: 'accounting', status: 'todo', description: '', notes: '', owner: 'Jun', due_on: day(-1), depends_on: [], blocked_by: [], ticket_id: null, ticket: null, position: 1 },
  { id: 'bt3', company_id: company.id, account_id: account.id, title: 'Renew trademark class 9', stage: 'trademark', status: 'in_progress', description: '', notes: '', owner: 'Mina', due_on: day(6), depends_on: [], blocked_by: [], ticket_id: null, ticket: null, position: 2 },
];
const mail = (id, subject, from, minutes, extra = {}) => ({
  id, connection_id: 'mc1', direction: 'inbound', status: 'received', from, to: ['ops@acme.example'], subject, preview: `${subject} — details inside.`,
  date: ago(minutes), created_at: ago(minutes), confirmed: false, confirmed_at: '', confirmed_by: '', revision: 1, last_error: '', attachments: [], reply: null, ...extra,
});
const messages = [
  mail('m1', 'Re: Quote for 200 BLDC motors', 'sales@motorparts.example', 25, { reply: { id: 'r1', status: 'review' } }),
  mail('m2', 'Invoice INV-2291 due Friday', 'billing@pcbhouse.example', 90),
  mail('m3', 'Shipment delayed to next week', 'logistics@freight.example', 240, { confirmed: true, confirmed_at: ago(200), confirmed_by: 'Mina' }),
];
const threads = messages.map((m) => ({ id: `th-${m.id}`, latest_id: m.id, subject: m.subject, preview: m.preview, last_at: m.date, count: 1, inbound: 1, outbound: 0, unconfirmed: m.confirmed ? 0 : 1, attachments: 0, senders: [m.from], connection_ids: ['mc1'], statuses: ['received'], replies: m.reply ? [m.reply.status] : [] }));
const mission = (id, title, status, minutes, extra = {}) => ({
  id, account_id: account.id, team_id: 'team-1', team_name: 'Release crew', title, status, orchestrator_agent_id: 'a1', orchestrator_name: 'Orchestrator', plan_version: 1,
  counts: { total: 6, done: status === 'completed' ? 6 : 3, failed: status === 'failed' ? 1 : 0, inFlight: status === 'running' ? 1 : 0, pending: 2 },
  started_at: ago(minutes), finished_at: ['completed', 'failed'].includes(status) ? ago(minutes - 12) : null, created_at: ago(minutes + 2), updated_at: ago(1), ...extra,
});
const missions = [
  mission('mi1', 'Ship 2.4 to the Play Store', 'running', 18),
  mission('mi2', 'Approve the release notes', 'paused', 55),
  mission('mi3', 'Nightly dependency audit', 'failed', 300),
  mission('mi4', 'Rotate staging certificates', 'completed', 1400),
];
const fnRuns = [
  { id: 'fr1', function_id: 'f1', function_key: 'deploy.preview', function_version: 3, account_id: account.id, ticket_id: null, parent_run_id: null, actor_type: 'user', actor_id: 'u-owner', actor_name: 'Mina', status: 'succeeded', inputs: {}, started_at: ago(70), completed_at: ago(68), error_message: '' },
  { id: 'fr2', function_id: 'f2', function_key: 'qa.smoke', function_version: 7, account_id: account.id, ticket_id: null, parent_run_id: null, actor_type: 'schedule', actor_id: 's1', actor_name: 'Nightly', status: 'failed', inputs: {}, started_at: ago(500), completed_at: ago(497), error_message: 'Timeout waiting for emulator' },
];
const schedules = [
  { id: 's1', account_id: account.id, name: 'Nightly smoke tests', enabled: true, cron: '0 2 * * *', interval_ms: null, next_run_at: ahead(320) },
  { id: 's2', account_id: account.id, name: 'Weekly dependency audit', enabled: true, cron: '0 9 * * 1', interval_ms: null, next_run_at: ahead(2900) },
];
const projects = [
  { id: 'p-app', name: 'Mobile app', account_id: account.id, repo_url: 'https://github.example/acme/mobile-app', description: '' },
  { id: 'p-api', name: 'Public API', account_id: account.id, repo_url: 'https://github.example/acme/api', description: '' },
];
const ticket = (id, title, status, project) => ({ id, title, status, project_id: project, account_id: account.id, priority: 'medium', tags: [], updated_at: ago(30), created_at: ago(600), assignee_name: null });

async function fixture(page) {
  await page.addInitScript(({ accountId }) => {
    localStorage.setItem('locale', 'en');
    localStorage.setItem('awb.locale', 'en');
    localStorage.setItem('auth_token', 'capture');
    localStorage.setItem('currentAccountId', accountId);
    localStorage.setItem('awb.ws.v1:u-owner:acct-main:sessions', JSON.stringify([{ managerId: 'host-dev', cli: 'codex', sessionId: 'sess-login', at: new Date().toISOString() }]));
    localStorage.setItem('awb.ws.v1:u-owner:acct-main:projects', JSON.stringify(['p-app', 'p-api']));
    localStorage.setItem('awb.ws.v1:u-owner:acct-main:assistant-results', JSON.stringify([
      { key: 'intake:a', workspace: 'dev', kind: 'dev.ticket', title: 'Login button crashes on Android 14', status: 'created', path: '/tickets?ticket=t-login', at: new Date(Date.now() - 600000).toISOString() },
      { key: 'intake:b', workspace: 'business', kind: 'business.task', title: 'Check whether the motor vendor replied', status: 'created', path: '/business/operations?company=co-acme&stage=payments&task=bt1', at: new Date(Date.now() - 3600000).toISOString() },
      { key: 'intake:c', workspace: 'automation', kind: 'automation.schedule', title: 'Run the smoke tests every Monday', status: 'preview', path: '/schedules', at: new Date(Date.now() - 7200000).toISOString() },
    ]));
    window.EventSource = class extends EventTarget { readyState = 1; close() { this.readyState = 2; } };
  }, { accountId: account.id });
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api/, '');
    let body = [];
    if (path === '/auth/me') body = { id: 'u-owner', name: 'Mina Park', role: 'admin', status: 'active', resolved_permissions: ['admin.access', 'agent_sessions.use', 'tickets.create', 'business.manage', 'marketing.manage', 'marketing.approve_spend', 'admin.agents', 'terminals.use', 'cli_memory.use', 'voice.use'], accounts: [account] };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/accounts') body = [account];
    else if (path === '/agent-sessions/hosts') body = [host];
    else if (path.endsWith('/usage-limits')) body = { events: [] };
    else if (path.endsWith(`/sessions/${session.session_id}`)) body = { session, live: session, events, next_before: null };
    else if (path.startsWith('/agent-sessions/') && path.endsWith('/sessions')) body = [session, session2];
    else if (path === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators: [{ id: 'op1', account_id: account.id, name: 'Juno', title: 'Release operator', manager_id: host.manager_id, cli: 'claude', session_id: 'sess-op', session_checker: false }] };
    else if (path.endsWith('/models')) body = { models: [] };
    else if (path === '/projects') body = projects;
    else if (path === '/tickets') body = { tickets: [ticket('t-login', 'Login button crashes on Android 14', 'in_progress', 'p-app'), ticket('t-page', 'Cursor pagination for /v2/orders', 'review', 'p-api')], tags: [] };
    else if (path.startsWith('/qa/scenarios')) body = [{ id: 'qa1', name: 'Checkout on a slow network', project_id: 'p-app', last_run_status: 'failed', last_run_at: ago(95) }];
    else if (path === '/business/companies') body = [company];
    else if (path === `/business/companies/${company.id}`) body = { company, tasks, connections: [], campaigns: [], events: [], formation_work: null };
    else if (path === '/business/mail/connections') body = { connections: [{ id: 'mc1', account_id: account.id, company_id: company.id, name: 'Operations inbox', provider: 'smtp_imap', purpose: 'operations', credential_id: 'cred-mail', config: { addresses: ['ops@acme.example'] }, enabled: true, interval_minutes: 5, revision: 1, status: 'ok', synced_at: ago(2), last_error: '', busy: false }], connectors: [], credentials: [] };
    else if (path === '/business/mail/messages') {
      const q = url.searchParams;
      const list = q.get('reply_status') === 'review' ? messages.filter((m) => m.reply?.status === 'review') : q.get('confirmed') === 'false' ? messages.filter((m) => !m.confirmed) : messages;
      body = q.get('view') === 'threads' ? { view: 'threads', threads, total: threads.length, offset: 0, limit: 50 } : { messages: list, total: list.length, offset: 0, limit: 50 };
    }
    else if (/^\/business\/mail\/messages\/[^/]+\/reply$/.test(path)) body = { id: 'r1', message_id: 'm1', connection_id: 'mc1', status: 'review', mode: 'review', objective: 'Confirm price and lead time', from: 'ops@acme.example', to: 'sales@motorparts.example', subject: 'Re: Quote for 200 BLDC motors', text: 'Thanks — 200 units at $14.20 works if you can ship by the 20th. Please confirm the lead time.', note: 'Price matches the budget approved on Monday.', revision: 1, last_error: '', room_id: '', outbound_message_id: '', notification_state: '', review_notification_state: '' };
    else if (/^\/business\/mail\/messages\/[^/]+$/.test(path)) { const m = messages.find((x) => path.endsWith(x.id)) || messages[0]; body = { ...m, text: `${m.preview}\n\nBest regards`, thread: { id: `th-${m.id}`, total: 1, messages: [m] } }; }
    else if (path === '/marketing/inbox') body = { total: 2, campaigns: [{ campaign_id: 'cmp1', account_id: account.id, name: 'Spring launch', channels_proposed: 0, posts_draft: 1, allocations_proposed: 0, spend_pending: 1, spend_unknown: 0, manual_awaiting_payment: 0, lists_held: 0, actionable: 2 }] };
    else if (path === '/marketing/campaigns') body = [];
    else if (path.startsWith('/orchestration/missions')) body = url.searchParams.get('status') === 'paused' ? missions.filter((m) => m.status === 'paused') : missions;
    else if (path === '/orchestration/teams' || path === '/teams') body = [{ id: 'team-1', name: 'Release crew', account_id: account.id, members: [], enabled: true }];
    else if (path.startsWith('/functions/runs')) body = fnRuns;
    else if (path === '/automation-schedules') body = schedules;
    else if (path.includes('/unread') || path.includes('/counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

const screens = [
  ['sessions', `/sessions/${host.manager_id}/codex/${session.session_id}`],
  ['business-mail', '/business/mail'],
  ['business-home', '/business/home'],
  ['automation-runs', PREFIX === 'before' ? '/missions' : '/automation'],
  ['assistant', '/assistant'],
  ['dev-home', '/dev'],
];

for (const [name, path] of screens) {
  for (const [device, size] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    test(`${PREFIX} ${name} ${device}`, async ({ page }) => {
      if (PREFIX === 'before' && ['business-home', 'dev-home'].includes(name)) test.skip(true, 'new screen');
      await page.setViewportSize(size);
      await fixture(page);
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(OUT, `${PREFIX}-${name}-${device}.png`) });
    });
  }
}

test(`${PREFIX} sessions desktop dark`, async ({ page }) => {
  test.skip(PREFIX === 'before', 'no theme switch before');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem('awb.theme', 'dark'));
  await fixture(page);
  await page.goto(`/sessions/${host.manager_id}/codex/${session.session_id}`);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(OUT, `${PREFIX}-sessions-desktop-dark.png`) });
});

for (const [device, size] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`${PREFIX} inventory template ${device}`, async ({ page }) => {
    test.skip(PREFIX === 'before', 'no inventory on main');
    await page.setViewportSize(size);
    await page.addInitScript(() => localStorage.setItem('locale', 'en'));
    await page.goto('/test/harness/inventory-template.html');
    await page.waitForSelector('[data-testid="inventory-home"]');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(OUT, `${PREFIX}-inventory-template-${device}.png`) });
  });
}

test(`${PREFIX} workspace switcher mobile`, async ({ page }) => {
  test.skip(PREFIX === 'before', 'no switcher before');
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.goto('/assistant');
  await page.waitForLoadState('networkidle');
  await page.getByTestId('workspace-switcher').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(OUT, `${PREFIX}-switcher-mobile.png`) });
});
