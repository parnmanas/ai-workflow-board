// Assistant intake: one request box that files work through each workspace's
// existing service (docs/app-modes.md "비서 접수").
//
// Fixed here:
//   1. the five example requests reach the right workspace; recurring wins
//   2. only Dev tickets and Business tasks are really created in this release
//   3. project/company targets are never guessed across accounts
//   4. per-workspace creation: created → link to the owning screen
//   5. retries never create a second record (ticket dedupe key / task marker)
//   6. permission denied and errors produce a card and create nothing
//
// 실행: node --import tsx --test test/assistant-intake.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INTAKE_CREATES,
  INTAKE_PERMISSION,
  INTAKE_WORKSPACE,
  businessTaskInput,
  classifyIntake,
  decideCompany,
  decideProject,
  dueDateFor,
  intakeMarker,
  newIntakeKey,
  scheduleDraft,
  stockRequest,
  ticketInput,
} from '../src/assistant/intake.ts';
import { businessTaskPath, createBusinessTask, createDevTicket } from '../src/assistant/run.ts';

test('the example requests go to the workspace that owns them', () => {
  const cases = [
    ['Login button crashes on Android — please fix it', 'dev.ticket'],
    ['안드로이드에서 로그인 버튼 누르면 앱이 죽어요 고쳐 주세요', 'dev.ticket'],
    ['Check whether the vendor replied about the quote', 'business.task'],
    ['거래처에서 견적 회신 왔는지 확인해 줘', 'business.task'],
    ['How many motors do we have in stock?', 'inventory.lookup'],
    ['모터 재고 몇 개 남았어?', 'inventory.lookup'],
    ['Reserve 4 motors for the demo', 'inventory.reserve'],
    ['모터 4개 예약해 줘', 'inventory.reserve'],
    ['Run the integration tests every Monday', 'automation.schedule'],
    ['매주 월요일에 테스트 돌려 줘', 'automation.schedule'],
  ];
  for (const [text, kind] of cases) {
    const c = classifyIntake(text);
    assert.equal(c.kind, kind, text);
    assert.equal(c.ambiguous, false, `${text} should not be ambiguous`);
  }
  assert.deepEqual(INTAKE_WORKSPACE, {
    'dev.ticket': 'dev',
    'business.task': 'business',
    'inventory.lookup': 'inventory',
    'inventory.reserve': 'inventory',
    'automation.schedule': 'automation',
  });
});

test('a request that fits two workspaces, or none, asks instead of guessing', () => {
  const both = classifyIntake('The vendor invoice export has a bug');
  assert.equal(both.ambiguous, true);
  assert.deepEqual(new Set(both.matches), new Set(['business.task', 'dev.ticket']));
  const none = classifyIntake('hello there');
  assert.equal(none.kind, null);
  assert.equal(classifyIntake('   ').kind, null);
});

test('only Dev tickets and Business tasks are created; the rest are previews', () => {
  assert.deepEqual(Object.entries(INTAKE_CREATES).filter(([, v]) => v).map(([k]) => k).sort(), ['business.task', 'dev.ticket']);
  // Creation uses the workspace's own permission — never a wider one.
  assert.equal(INTAKE_PERMISSION['dev.ticket'], 'tickets.create');
  assert.equal(INTAKE_PERMISSION['business.task'], 'business.manage');
  // Previews describe, they do not act.
  assert.deepEqual(scheduleDraft('Run the tests every Monday'), { name: 'Run the tests every Monday', cron: '0 9 * * 1', cadence: 'weekly' });
  assert.equal(scheduleDraft('매일 백업').cadence, 'daily');
  assert.deepEqual(stockRequest('모터 4개 예약해 줘'), { item: '모터', quantity: 4 });
  assert.deepEqual(stockRequest('Reserve 4 motors'), { item: 'motors', quantity: 4 });
});

const projects = [
  { id: 'p-app', name: 'Mobile app', account_id: 'acct-1' },
  { id: 'p-web', name: 'Website', account_id: 'acct-1' },
];

test('Dev project target: named, single, or ask — accounts are never guessed', () => {
  assert.deepEqual(decideProject('Website build fails', projects), { state: 'ready', target: projects[1] });
  assert.deepEqual(decideProject('crash on login', [projects[0]]), { state: 'ready', target: projects[0] });
  assert.deepEqual(decideProject('crash on login', []), { state: 'ready', target: null });
  const sameAccount = decideProject('crash on login', projects);
  assert.equal(sameAccount.state, 'choose');
  assert.equal(sameAccount.reason, 'target');
  const crossAccount = decideProject('crash on login', [...projects, { id: 'p-x', name: 'Partner portal', account_id: 'acct-2' }]);
  assert.equal(crossAccount.state, 'choose');
  assert.equal(crossAccount.reason, 'account', 'projects in two accounts and none named → ask which account');
  assert.deepEqual(decideProject('crash', projects, ''), { state: 'ready', target: null }, '"No project" is an explicit choice');
  assert.deepEqual(decideProject('crash', projects, 'p-app'), { state: 'ready', target: projects[0] });
  assert.equal(decideProject('crash', projects, 'p-unknown').state, 'choose', 'a stale choice asks again');
});

test('Business company target: never guessed, cross-account asks for the account', () => {
  const companies = [
    { id: 'c1', name: 'Acme Korea', account_id: 'acct-1' },
    { id: 'c2', name: 'Acme US', account_id: 'acct-2' },
  ];
  assert.deepEqual(decideCompany('Did Acme US reply?', companies), { state: 'ready', target: companies[1] });
  const ask = decideCompany('Did the vendor reply?', companies);
  assert.equal(ask.state, 'choose');
  assert.equal(ask.reason, 'account');
  assert.equal(decideCompany('Did the vendor reply?', [companies[0], { id: 'c3', name: 'Beta', account_id: 'acct-1' }]).reason, 'target');
  assert.deepEqual(decideCompany('Did the vendor reply?', [companies[0]]), { state: 'ready', target: companies[0] });
  assert.equal(decideCompany('x', companies, '').state, 'choose', 'there is no "no company" choice');
});

test('create bodies carry the idempotency key and nothing else invented', () => {
  const key = newIntakeKey(() => '00000000-aaaa-bbbb-cccc-000000000001');
  assert.equal(key, 'intake:00000000-aaaa-bbbb-cccc-000000000001');
  const body = ticketInput('Login crashes\nsteps: tap login', key, 'p-app');
  assert.equal(body.title, 'Login crashes');
  assert.equal(body.project_id, 'p-app');
  assert.equal(body.operational_dedupe_key, key);
  assert.match(body.description, /\[intake:00000000-aaaa-bbbb-cccc-000000000001\] via Assistant$/);
  const today = new Date(2026, 0, 10);
  const task = businessTaskInput('거래처 회신 확인 내일까지', key, today);
  assert.equal(task.status, 'waiting');
  assert.equal(task.stage, 'payments');
  assert.equal(task.due_on, '2026-01-11');
  assert.ok(task.notes.includes(intakeMarker(key)));
  assert.equal(dueDateFor('no date here', today), null, 'no due date unless stated');
});

// ─── Fake services standing in for the existing REST endpoints ───────────────

function ticketServer({ deny = false, failOnce = false } = {}) {
  const tickets = [];
  let failures = failOnce ? 1 : 0;
  return {
    tickets,
    calls: [],
    async createTicket(accountId, data) {
      this.calls.push({ accountId, data });
      if (deny) throw Object.assign(new Error('Forbidden'), { status: 403 });
      const existing = tickets.find((t) => t.key === data.operational_dedupe_key);
      if (existing) {
        if (existing.accountId !== accountId) throw Object.assign(new Error('This request key was already used.'), { status: 409 });
        return { ...existing, replayed: true };
      }
      const ticket = { id: `t${tickets.length + 1}`, title: data.title, account_id: accountId, accountId, key: data.operational_dedupe_key };
      tickets.push(ticket);
      // The ticket is stored, but the response is lost (network drop / proxy timeout).
      if (failures > 0) { failures -= 1; throw Object.assign(new Error('Network error'), { status: 502 }); }
      return ticket;
    },
  };
}

test('Dev: creates a ticket and links to its owning screen', async () => {
  const server = ticketServer();
  const result = await createDevTicket(server, { text: 'Login crashes', key: 'intake:k1', accountId: 'acct-1', project: projects[0] });
  assert.equal(result.status, 'created');
  assert.equal(result.workspace, 'dev');
  assert.equal(result.path, '/tickets?ticket=t1');
  assert.match(result.message, /Mobile app/);
  assert.equal(server.tickets.length, 1);
});

test('Dev: the ticket goes to the project’s account, not whatever account is selected', async () => {
  const server = ticketServer();
  await createDevTicket(server, { text: 'crash', key: 'intake:k2', accountId: 'acct-1', project: { id: 'p-x', name: 'Partner portal', account_id: 'acct-2' } });
  assert.equal(server.calls[0].accountId, 'acct-2');
});

test('Dev: a retry after a lost response returns the same ticket instead of a second one', async () => {
  const server = ticketServer({ failOnce: true });
  const input = { text: 'Login crashes', key: 'intake:k3', accountId: 'acct-1', project: null };
  const first = await createDevTicket(server, input);
  assert.equal(first.status, 'failed');
  assert.equal(first.path, null);
  assert.match(first.message, /Retrying is safe/);
  const retry = await createDevTicket(server, input);
  assert.equal(retry.status, 'replayed');
  assert.equal(retry.path, '/tickets?ticket=t1');
  assert.equal(server.tickets.length, 1, 'exactly one ticket exists');
});

test('Dev: permission denied creates nothing and says so', async () => {
  const server = ticketServer({ deny: true });
  const result = await createDevTicket(server, { text: 'crash', key: 'intake:k4', accountId: 'acct-1', project: null });
  assert.equal(result.status, 'denied');
  assert.equal(result.path, null);
  assert.match(result.message, /Nothing was created/);
  assert.equal(server.tickets.length, 0);
});

test('Dev: a key reused for another account is refused, not replayed', async () => {
  const server = ticketServer();
  await createDevTicket(server, { text: 'crash', key: 'intake:k5', accountId: 'acct-1', project: null });
  const other = await createDevTicket(server, { text: 'crash', key: 'intake:k5', accountId: 'acct-2', project: null });
  assert.equal(other.status, 'failed');
  assert.equal(other.path, null);
  assert.equal(server.tickets.length, 1);
});

function businessServer({ deny = false, missing = false, conflicts = 0, loseResponse = false } = {}) {
  const company = { id: 'c1', name: 'Acme Korea', revision: 3 };
  const tasks = [];
  let pendingConflicts = conflicts;
  let lose = loseResponse;
  return {
    tasks,
    saves: 0,
    async getBusinessCompany(id) {
      if (missing || id !== company.id) throw Object.assign(new Error('Not found'), { status: 404 });
      if (deny) throw Object.assign(new Error('Forbidden'), { status: 403 });
      return { company: { ...company }, tasks: tasks.map((t) => ({ ...t })), connections: [], campaigns: [], events: [] };
    },
    async saveBusinessTask(companyId, taskId, input) {
      this.saves += 1;
      if (input.revision !== company.revision || pendingConflicts > 0) {
        if (pendingConflicts > 0) { pendingConflicts -= 1; company.revision += 1; }
        throw Object.assign(new Error('Revision changed'), { status: 409 });
      }
      company.revision += 1;
      const task = { id: `bt${tasks.length + 1}`, company_id: companyId, ...input };
      tasks.push(task);
      if (lose) { lose = false; throw Object.assign(new Error('Gateway timeout'), { status: 504 }); }
      return task;
    },
  };
}

const company = { id: 'c1', name: 'Acme Korea' };

test('Business: creates a task through the company revision check and links to it', async () => {
  const server = businessServer();
  const result = await createBusinessTask(server, { text: 'Check whether the vendor replied', key: 'intake:b1', company }, new Date(2026, 0, 10));
  assert.equal(result.status, 'created');
  assert.equal(result.workspace, 'business');
  assert.equal(result.path, businessTaskPath('c1', { id: 'bt1', stage: 'payments' }));
  assert.equal(server.tasks.length, 1);
  assert.equal(server.tasks[0].revision, 3);
});

test('Business: a retry finds the task this request already made', async () => {
  const server = businessServer({ loseResponse: true });
  const input = { text: 'Check whether the vendor replied', key: 'intake:b2', company };
  const first = await createBusinessTask(server, input);
  assert.equal(first.status, 'failed');
  assert.match(first.message, /Retrying is safe/);
  const retry = await createBusinessTask(server, input);
  assert.equal(retry.status, 'replayed');
  assert.equal(retry.path, businessTaskPath('c1', { id: 'bt1', stage: 'payments' }));
  assert.equal(server.tasks.length, 1, 'exactly one task exists');
});

test('Business: a stale revision re-reads once, then reports instead of looping', async () => {
  const once = businessServer({ conflicts: 1 });
  const ok = await createBusinessTask(once, { text: 'Follow up with supplier', key: 'intake:b3', company });
  assert.equal(ok.status, 'created');
  assert.equal(once.saves, 2);

  const twice = businessServer({ conflicts: 2 });
  const failed = await createBusinessTask(twice, { text: 'Follow up with supplier', key: 'intake:b4', company });
  assert.equal(failed.status, 'failed');
  assert.equal(twice.saves, 2, 'no more than one automatic re-read');
  assert.equal(twice.tasks.length, 0);
});

test('Business: permission denied and unknown company create nothing', async () => {
  const denied = await createBusinessTask(businessServer({ deny: true }), { text: 'x', key: 'intake:b5', company });
  assert.equal(denied.status, 'denied');
  assert.equal(denied.path, null);
  const missing = await createBusinessTask(businessServer({ missing: true }), { text: 'x', key: 'intake:b6', company });
  assert.equal(missing.status, 'failed');
  assert.match(missing.message, /not available/);
});
