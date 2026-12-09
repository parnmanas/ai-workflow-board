// Assistant intake: one request box that files work through each workspace's
// existing service (docs/app-modes.md "비서 접수").
//
// Fixed here:
//   1. the five example requests reach the right workspace; recurring wins
//   2. Dev tickets, Business tasks and Inventory reservations are created and a
//      stock check is answered; schedules stay previews
//   3. project/company targets are never guessed across accounts
//   4. per-workspace creation: created → link to the owning screen
//   5. retries never create a second record (ticket dedupe key / task marker)
//   6. permission denied and errors produce a card and create nothing
//   7. Inventory: a stock check records nothing; a reservation needs project,
//      item and quantity settled, uses the request key as its idempotency key
//      and leaves the available-stock decision to the server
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
  decideStockItem,
  dueDateFor,
  intakeMarker,
  newIntakeKey,
  reservationInput,
  scheduleDraft,
  stockQueries,
  stockSpecFit,
  stockRequest,
  ticketInput,
} from '../src/assistant/intake.ts';
import { businessTaskPath, createBusinessTask, createDevTicket, findStock, lookupInventory, reserveInventory } from '../src/assistant/run.ts';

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

test('Dev, Business and Inventory act through their own services; schedules stay previews', () => {
  assert.deepEqual(Object.entries(INTAKE_CREATES).filter(([, v]) => !v).map(([k]) => k), ['automation.schedule']);
  // Creation uses the workspace's own permission — never a wider one.
  assert.equal(INTAKE_PERMISSION['dev.ticket'], 'tickets.create');
  assert.equal(INTAKE_PERMISSION['business.task'], 'business.manage');
  assert.equal(INTAKE_PERMISSION['inventory.reserve'], 'inventory.manage', 'reserving needs the Inventory write permission');
  assert.equal(INTAKE_PERMISSION['inventory.lookup'], undefined, 'a stock check needs account access only, like the Inventory list');
  // Previews describe, they do not act.
  assert.deepEqual(scheduleDraft('Run the tests every Monday'), { name: 'Run the tests every Monday', cron: '0 9 * * 1', cadence: 'weekly' });
  assert.equal(scheduleDraft('매일 백업').cadence, 'daily');
  assert.deepEqual(stockRequest('모터 4개 예약해 줘'), { item: '모터', quantity: 4, quantityState: 'ok', candidates: [] });
  assert.deepEqual(stockRequest('Reserve 4 motors'), { item: 'motors', quantity: 4, quantityState: 'ok', candidates: [] });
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

// ─── Inventory ───────────────────────────────────────────────────────────────

test('stock requests: quantity, item and project are told apart; digits in a name stay in the name', () => {
  assert.deepEqual(stockRequest('Reserve 4 motors for Rover', ['Rover']), { item: 'motors', quantity: 4, quantityState: 'ok', candidates: [] });
  assert.deepEqual(stockRequest('로버 프로젝트에 모터 3개 잡아줘', ['로버']), { item: '모터', quantity: 3, quantityState: 'ok', candidates: [] });
  assert.deepEqual(stockRequest('모터 4개예약'), { item: '모터', quantity: 4, quantityState: 'ok', candidates: [] });
  assert.deepEqual(stockRequest('Is there any M3 hex bolt left?'), { item: 'M3 hex bolt', quantity: null, quantityState: 'missing', candidates: [] });
  assert.deepEqual(stockRequest('reserve 2 12V motors'), { item: '12V motors', quantity: 2, quantityState: 'ok', candidates: [] });
  assert.deepEqual(stockRequest('How many motors are in stock?'), { item: 'motors', quantity: null, quantityState: 'missing', candidates: [] });
  assert.deepEqual(stockRequest('모터 재고 몇 개 남았어?'), { item: '모터', quantity: null, quantityState: 'missing', candidates: [] });
  assert.deepEqual(stockQueries('motors demo'), ['motors demo', 'motors', 'motor', 'demo']);
  assert.deepEqual(stockQueries('모터를'), ['모터를', '모터']);
  assert.deepEqual(stockQueries(''), []);
});

const motor = { item_id: 'i-motor', sku: 'MOT-12', name: 'Motor', model: '12V', kind: 'quantity', unit: 'pcs', available: 6, reserved: 2, on_hand: 8, lent: 0, low_stock: false, locations: [], link: '/inventory/items/i-motor' };
const motorMount = { ...motor, item_id: 'i-mount', sku: 'MOT-MNT', name: 'Motor mount', model: '', available: 1, reserved: 0, on_hand: 1, low_stock: true, link: '/inventory/items/i-mount' };

test('stock requests: a model number, size or voltage is never the count; unclear counts are asked', () => {
  // Review regressions: the old pattern read the first free-standing number ("5" of "5 V", "220" of "220 mm").
  assert.deepEqual(stockRequest('28BYJ-48 5 V B87 모터 3개 잡아줘'), { item: '28BYJ-48 5 V B87 모터', quantity: 3, quantityState: 'ok', candidates: [] });
  assert.deepEqual(stockRequest('MGN9H 220 mm 레일 2개 잡아줘'), { item: 'MGN9H 220 mm 레일', quantity: 2, quantityState: 'ok', candidates: [] });
  assert.deepEqual(stockRequest('MGN9H 220 mm 레일 잡아줘'), { item: 'MGN9H 220 mm 레일', quantity: null, quantityState: 'missing', candidates: [] });
  // Specs glued or spaced, decimals, and counters other than 개.
  assert.equal(stockRequest('12V 모터 2개 예약').quantity, 2);
  assert.deepEqual(stockRequest('2.5 A 퓨즈 3개 잡아줘'), { item: '2.5 A 퓨즈', quantity: 3, quantityState: 'ok', candidates: [] });
  assert.equal(stockRequest('NEMA17 42 mm 스테퍼 2대 잡아줘').quantity, 2);
  assert.equal(stockRequest('모터 세 개 잡아줘').quantity, 3);
  assert.equal(stockRequest('reserve 3 pcs of 608ZZ bearings').quantity, 3);
  // A bare number without a counter may be a size: asked, kept in the item, never used.
  assert.deepEqual(stockRequest('MGN9H 220 레일 잡아줘'), { item: 'MGN9H 220 레일', quantity: null, quantityState: 'ambiguous', candidates: [220] });
  assert.deepEqual(stockRequest('모터 3 잡아줘'), { item: '모터 3', quantity: null, quantityState: 'ambiguous', candidates: [3] });
  // A counted number beats a bare one; several different counts are asked.
  assert.equal(stockRequest('MGN9H 220 레일 2개 잡아줘').quantity, 2);
  assert.deepEqual(stockRequest('모터 3개랑 레일 2개 잡아줘').candidates, [3, 2]);
  assert.equal(stockRequest('모터 3개랑 레일 2개 잡아줘').quantityState, 'ambiguous');
  assert.equal(stockRequest('모터 3개 아니 4개 잡아줘').quantityState, 'ambiguous');
  assert.equal(stockRequest('모터 3개, 3개 잡아줘').quantity, 3, 'the same count twice is one count');
  // Durations and zero are not counts to reserve.
  assert.equal(stockRequest('3개월 동안 모터 2개 예약').quantity, 2);
  assert.deepEqual(stockRequest('모터 0개 잡아줘'), { item: '모터', quantity: null, quantityState: 'missing', candidates: [] });
});

test('reservation item: one match, an exact name, or ask — look-alikes are never picked', () => {
  assert.deepEqual(decideStockItem('motor', [motor]), { state: 'ready', target: motor });
  assert.deepEqual(decideStockItem('motor', [motor, motorMount]), { state: 'ready', target: motor }, 'the exact name wins');
  assert.deepEqual(decideStockItem('mot', [motor, motorMount]), { state: 'choose', reason: 'target', options: [motor, motorMount] });
  assert.deepEqual(decideStockItem('mot', [motor, motorMount], 'i-mount'), { state: 'ready', target: motorMount });
  assert.equal(decideStockItem('mot', [motor, motorMount], 'gone').state, 'choose', 'an unknown choice asks again');
});

test('stock items: a different size is never picked; a missing size or model is asked; the whole request phrase decides', () => {
  const rail150 = { item_id: 'r150', name: 'MGN9H 150 mm 레일', sku: 'RAIL-MGN9H-150', model: '' };
  const rail220 = { item_id: 'r220', name: 'MGN9H 220 mm 레일', sku: 'RAIL-MGN9H-220', model: '' };
  const railBare = { item_id: 'rx', name: 'MGN9H 레일', sku: 'RAIL-MGN9H', model: '' };
  const railSku = { item_id: 'rs', name: 'MGN9H 레일', sku: 'RAIL-MGN9H-220', model: '' };
  const stepper = { item_id: 'st', name: '28BYJ-48 5 V B87 모터', sku: 'MOT-28BYJ', model: '' };
  const wanted = 'MGN9H 220 mm 레일';

  // The bug: "MGN9H" (a fallback word) found only the 150 mm rail, and one match used to be picked.
  assert.deepEqual(decideStockItem('MGN9H', [rail150], null, wanted), { state: 'mismatch', options: [rail150], conflicts: ['220 mm'] });
  assert.deepEqual(decideStockItem('MGN9H', [rail150, rail220], null, wanted), { state: 'ready', target: rail220 });
  assert.deepEqual(decideStockItem('MGN9H', [railBare], null, wanted), { state: 'choose', reason: 'unconfirmed', options: [railBare] });
  assert.deepEqual(decideStockItem('MGN9H', [rail150, railBare], null, wanted), { state: 'choose', reason: 'unconfirmed', options: [railBare] }, 'the 150 mm rail is not offered');
  assert.deepEqual(decideStockItem('MGN9H', [railSku], null, wanted), { state: 'ready', target: railSku }, 'a size in the SKU counts');
  assert.deepEqual(decideStockItem('MGN9H', [rail150], 'r150', wanted), { state: 'ready', target: rail150 }, 'an explicit choice is the user’s');

  assert.equal(stockSpecFit('MGN9H 220미리 레일', rail220).fit, 'fits', '미리 is mm');
  assert.equal(stockSpecFit('MGN9H 220mm 레일을', rail220).fit, 'fits');
  assert.equal(stockSpecFit('MGN9H 22 mm 레일', rail220).fit, 'conflicts', '22 mm is not 220 mm');
  assert.equal(stockSpecFit('MGN12H 220 mm 레일', rail220).fit, 'unconfirmed', 'another model is not on it');
  assert.equal(stockSpecFit('28BYJ-48 5 V B87 모터', stepper).fit, 'fits');
  assert.equal(stockSpecFit('28byj48 5V 모터', stepper).fit, 'fits', 'spacing and hyphens do not matter');
  assert.equal(stockSpecFit('28BYJ-48 12 V 모터', stepper).fit, 'conflicts', '12 V is not 5 V');
  assert.equal(stockSpecFit('motors', { item_id: 'm', name: 'Motor', sku: 'MOT-1', model: '' }).fit, 'fits', 'plural');
  assert.equal(stockSpecFit('M3 볼트 10mm', { item_id: 'b', name: 'M3 볼트 12 mm', sku: '', model: '' }).fit, 'conflicts');
  const body = reservationInput('Reserve 4 motors for Rover', 'intake:r1', { projectId: 'p-rover', itemId: 'i-motor', quantity: 4 });
  assert.deepEqual(Object.keys(body).sort(), ['item_id', 'note', 'project_id', 'quantity']);
  assert.match(body.note, /\[intake:r1\] via Assistant$/);
});

function inventoryServer({ items = [motor, motorMount], deny = false, failOnce = false, readDenied = false } = {}) {
  const reservations = [];
  let failures = failOnce ? 1 : 0;
  return {
    reservations,
    lookups: [],
    calls: [],
    async lookupStock(accountId, q) {
      this.lookups.push({ accountId, q });
      if (readDenied) throw Object.assign(new Error('Forbidden'), { status: 403 });
      const needle = q.toLowerCase();
      return { query: q, matches: items.filter((i) => [i.name, i.sku, i.model].some((v) => v.toLowerCase().includes(needle))), truncated: false };
    },
    async reserveStock(accountId, key, input) {
      this.calls.push({ accountId, key, input });
      if (deny) throw Object.assign(new Error('Permission required: inventory.manage'), { status: 403 });
      const item = items.find((i) => i.item_id === input.item_id);
      const existing = reservations.find((r) => r.key === key);
      if (existing) {
        if (existing.input.item_id !== input.item_id || existing.input.quantity !== input.quantity) throw Object.assign(new Error('같은 idempotency_key 로 다른 요청을 보냈습니다.'), { status: 409 });
        return { replayed: true, link: `/inventory/reservations/${existing.id}`, reservation: { id: existing.id, quantity: input.quantity, project_id: input.project_id }, item: { name: item.name, unit: item.unit, available: item.available } };
      }
      if (item.available < input.quantity) throw Object.assign(new Error('가용 수량이 부족합니다.'), { status: 409 });
      item.available -= input.quantity;
      const reservation = { id: `r${reservations.length + 1}`, key, accountId, input };
      reservations.push(reservation);
      // Stored, but the response is lost.
      if (failures > 0) { failures -= 1; throw Object.assign(new Error('Network error'), { status: 502 }); }
      return { replayed: false, link: `/inventory/reservations/${reservation.id}`, reservation: { id: reservation.id, quantity: input.quantity, project_id: input.project_id }, item: { name: item.name, unit: item.unit, available: item.available } };
    },
  };
}

test('Inventory: a stock check answers from the lookup, links to the item and records nothing', async () => {
  const server = inventoryServer({ items: [{ ...motor }] });
  const one = await lookupInventory(server, { text: 'How many motors are in stock?', key: 'intake:l1', accountId: 'acct-1' });
  assert.equal(one.status, 'answered');
  assert.equal(one.workspace, 'inventory');
  assert.equal(one.path, '/inventory/items/i-motor');
  assert.match(one.message, /Motor: 6 pcs available, 2 reserved, 8 on hand/);
  assert.deepEqual(server.lookups.map((l) => l.q), ['motors', 'motor'], 'the plural is retried as a word');
  assert.equal(server.lookups.every((l) => l.accountId === 'acct-1'), true);
  assert.equal(server.calls.length, 0, 'a stock check never reserves');

  const many = await lookupInventory(inventoryServer(), { text: 'Is there any motor left?', key: 'intake:l2', accountId: 'acct-1' });
  assert.equal(many.status, 'answered');
  assert.equal(many.message.includes('Motor mount'), true);
  assert.match(many.message, /Low stock/, 'low stock is said in words');

  const none = await lookupInventory(inventoryServer(), { text: 'Do we have any servo in stock?', key: 'intake:l3', accountId: 'acct-1' });
  assert.equal(none.status, 'answered');
  assert.equal(none.path, '/inventory?q=servo');
  const vague = await lookupInventory(inventoryServer(), { text: 'check stock', key: 'intake:l4', accountId: 'acct-1' });
  assert.equal(vague.status, 'choose');
  const denied = await lookupInventory(inventoryServer({ readDenied: true }), { text: 'motor stock', key: 'intake:l5', accountId: 'acct-2' });
  assert.equal(denied.status, 'denied');
  assert.equal(denied.path, null);
});

test('Inventory: a reservation goes through the reservation service with the request key and links to it', async () => {
  const server = inventoryServer({ items: [{ ...motor }] });
  const found = await findStock(server, 'acct-1', 'motors');
  const result = await reserveInventory(server, { text: 'Reserve 4 motors for Rover', key: 'intake:r1', accountId: 'acct-1', project: { id: 'p-rover', name: 'Rover' }, item: found.matches[0], quantity: 4 });
  assert.equal(result.status, 'created');
  assert.equal(result.path, '/inventory/reservations/r1');
  assert.match(result.message, /Reserved Motor × 4 pcs for Rover\. 2 pcs still available\./);
  assert.deepEqual(server.calls.map((c) => [c.accountId, c.key, c.input.project_id, c.input.item_id, c.input.quantity]), [['acct-1', 'intake:r1', 'p-rover', 'i-motor', 4]]);
});

test('Inventory: a retry after a lost response returns the same reservation; stock is reserved once', async () => {
  const server = inventoryServer({ items: [{ ...motor }], failOnce: true });
  const input = { text: 'Reserve 4 motors for Rover', key: 'intake:r2', accountId: 'acct-1', project: { id: 'p-rover', name: 'Rover' }, item: motor, quantity: 4 };
  const first = await reserveInventory(server, input);
  assert.equal(first.status, 'failed');
  assert.match(first.message, /Retrying is safe/);
  const second = await reserveInventory(server, input);
  assert.equal(second.status, 'replayed');
  assert.equal(second.path, '/inventory/reservations/r1');
  assert.equal(server.reservations.length, 1);
  assert.deepEqual(server.calls.map((c) => c.key), ['intake:r2', 'intake:r2']);
});

test('Inventory: no permission, not enough stock and a reused key reserve nothing and say so', async () => {
  const base = { text: 'Reserve 4 motors for Rover', accountId: 'acct-1', project: { id: 'p-rover', name: 'Rover' }, item: motor, quantity: 4 };
  const denied = await reserveInventory(inventoryServer({ deny: true }), { ...base, key: 'intake:r3' });
  assert.equal(denied.status, 'denied');
  assert.equal(denied.path, null);
  const short = inventoryServer({ items: [{ ...motor, available: 3 }] });
  const tooMany = await reserveInventory(short, { ...base, key: 'intake:r4', item: { ...motor, available: 3 } });
  assert.equal(tooMany.status, 'failed');
  assert.match(tooMany.message, /Not enough available stock for Motor × 4 pcs \(3 available when checked\)/);
  assert.equal(short.reservations.length, 0);
  const reused = inventoryServer({ items: [{ ...motor }] });
  await reserveInventory(reused, { ...base, key: 'intake:r5' });
  const other = await reserveInventory(reused, { ...base, key: 'intake:r5', quantity: 1 });
  assert.equal(other.status, 'failed');
  assert.match(other.message, /already used for different work/);
  assert.equal(reused.reservations.length, 1);
});
