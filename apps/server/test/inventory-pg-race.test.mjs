import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createProject, createUser } from './helpers/fixtures.mjs';
import { InventoryService } from '../dist/modules/inventory/inventory.service.js';

// docs/inventory.md — Postgres 의 진짜 동시 트랜잭션(커넥션 풀)에서 예약 · 출고 · 대여 경쟁과 멱등 키 경쟁이
// 재고를 음수로 만들거나 두 번 적용되지 않는지 본다. SQLite 는 쓰기를 한 줄로 세우므로 이 파일은 PG 전용이다.
const IS_PG = process.env.DB_TYPE === 'postgres';
const SKIP = !IS_PG;

const actor = { type: 'user', id: 'race-user', name: 'Race tester' };
const key = () => `race-${randomUUID()}`;
const status = error => (typeof error?.getStatus === 'function' ? error.getStatus() : 500);

test('Inventory on Postgres: concurrent writers never over-reserve, overdraw or double-apply', { skip: SKIP, timeout: 240000 }, async t => {
  const { app, modules } = await bootApp();
  t.after(() => closeTestApp(app));
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  assert.equal(ds.options.type, 'postgres');
  const inventory = app.get(InventoryService);
  const owner = await createUser(app, token, { name: 'race-owner', role: 'admin' });
  const account = await createAccount(app, token, 'inventory-race', { ownerUserId: owner.id });
  const A = account.id;
  const project = await createProject(app, token, A, { name: 'race-project' });
  const location = (await inventory.createLocation(A, { idempotency_key: key(), code: 'RACK-A', name: 'Rack A' }, actor)).location;
  const spare = (await inventory.createLocation(A, { idempotency_key: key(), code: 'RACK-B', name: 'Rack B' }, actor)).location;
  const bolts = (await inventory.createItem(A, { idempotency_key: key(), sku: 'M3-BOLT', name: 'M3 bolt', kind: 'quantity', unit: 'pcs' }, actor)).item;
  await inventory.recordMovement(A, { idempotency_key: key(), kind: 'receive', item_id: bolts.id, location_id: location.id, quantity: 100 }, actor);
  const summary = () => inventory.itemSummary(A, bolts.id);

  await t.test('60 concurrent reservations stay within 100 available', async () => {
    const sizes = Array.from({ length: 60 }, (_, i) => (i % 5) + 1);
    const results = await Promise.allSettled(sizes.map(quantity =>
      inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: bolts.id, quantity }, actor)));
    const won = results.filter(r => r.status === 'fulfilled');
    const lost = results.filter(r => r.status === 'rejected');
    for (const r of lost) assert.equal(status(r.reason), 409, String(r.reason?.message));
    const reserved = won.reduce((sum, r) => sum + r.value.reservation.quantity, 0);
    assert.ok(reserved <= 100, `reserved ${reserved}`);
    assert.ok(reserved >= 96, `stock left unused while requests failed: ${reserved}`);
    const after = await summary();
    assert.equal(after.qty_reserved, reserved);
    assert.ok(after.available >= 0);
    const seqs = (await ds.getRepository('InventoryLedgerEntry').find({ where: { item_id: bolts.id, kind: 'reserve' } })).map(e => e.item_seq);
    assert.equal(new Set(seqs).size, seqs.length, 'every winning reservation saw a distinct stock version');
    for (const r of won) await inventory.releaseReservation(A, r.value.reservation.id, { idempotency_key: key() }, actor);
    assert.equal((await summary()).qty_reserved, 0);
  });

  await t.test('issues, moves and reservations racing on the same stock never go negative', async () => {
    const work = [];
    for (let i = 0; i < 30; i++) {
      work.push(inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: bolts.id, location_id: location.id, quantity: 3 }, actor));
      work.push(inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: bolts.id, quantity: 2 }, actor));
      work.push(inventory.recordMovement(A, { idempotency_key: key(), kind: 'move', item_id: bolts.id, location_id: location.id, to_location_id: spare.id, quantity: 1 }, actor));
    }
    const results = await Promise.allSettled(work);
    for (const r of results.filter(r => r.status === 'rejected')) assert.equal(status(r.reason), 409, String(r.reason?.message));
    const after = await summary();
    assert.ok(after.qty_on_hand >= after.qty_reserved && after.available >= 0, JSON.stringify(after));
    const balances = await ds.getRepository('InventoryBalance').find({ where: { item_id: bolts.id } });
    assert.ok(balances.every(b => b.qty_on_hand >= 0));
    assert.equal(balances.reduce((n, b) => n + b.qty_on_hand, 0), after.qty_on_hand);
    const reconcile = await inventory.reconcile(A);
    assert.equal(reconcile.ok, true, JSON.stringify(reconcile.mismatches));
  });

  await t.test('20 concurrent requests with one idempotency key apply once', async () => {
    const before = await summary();
    const k = key();
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      inventory.recordMovement(A, { idempotency_key: k, kind: 'receive', item_id: bolts.id, location_id: location.id, quantity: 7 }, actor)));
    assert.equal(new Set(results.map(r => r.operation_id)).size, 1);
    assert.equal(results.filter(r => !r.replayed).length, 1);
    assert.equal((await summary()).qty_on_hand, before.qty_on_hand + 7);
    assert.equal(await ds.getRepository('InventoryOperation').countBy({ account_id: A, idempotency_key: k }), 1);
  });

  await t.test('unit auto-pick and lending hand each unit to exactly one request', async () => {
    const scopes = (await inventory.createItem(A, { idempotency_key: key(), sku: 'SCOPE', name: 'Scope', kind: 'unit' }, actor)).item;
    await inventory.recordMovement(A, { idempotency_key: key(), kind: 'receive', item_id: scopes.id, location_id: location.id, serials: Array.from({ length: 10 }, (_, i) => `S-${String(i).padStart(2, '0')}`) }, actor);
    const results = await Promise.allSettled(Array.from({ length: 16 }, () =>
      inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: scopes.id, quantity: 1 }, actor)));
    const won = results.filter(r => r.status === 'fulfilled');
    assert.equal(won.length, 10);
    for (const r of results.filter(r => r.status === 'rejected')) assert.equal(status(r.reason), 409);
    const units = await ds.getRepository('InventoryUnit').find({ where: { item_id: scopes.id } });
    assert.equal(new Set(units.map(u => u.reservation_id)).size, 10, 'no unit is shared by two reservations');
    // 같은 개체를 서로 다른 키로 동시에 대여 — 하나만 이긴다.
    const target = units[0];
    const lends = await Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
      inventory.lendUnit(A, target.id, { idempotency_key: key(), borrower: `Borrower ${i}`, reservation_id: target.reservation_id }, actor)));
    assert.equal(lends.filter(r => r.status === 'fulfilled').length, 1);
    for (const r of lends.filter(r => r.status === 'rejected')) assert.equal(status(r.reason), 409);
    const item = await inventory.itemSummary(A, scopes.id);
    assert.deepEqual([item.qty_on_hand, item.qty_reserved, item.qty_lent], [9, 9, 1]);
    assert.equal((await inventory.reconcile(A)).ok, true);
  });

  await t.test('writers wait for the item row lock and the CHECK constraint is the last guard', async () => {
    const { Client } = await import('pg');
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASS || '', database: process.env.DB_NAME });
    await client.connect();
    t.after(() => client.end().catch(() => {}));
    if (process.env.DB_SCHEMA) await client.query(`SET search_path TO "${process.env.DB_SCHEMA}", public`);
    await client.query('BEGIN');
    await client.query('SELECT id FROM inventory_items WHERE id = $1 FOR UPDATE', [bolts.id]);
    let settled = false;
    const pending = inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: bolts.id, quantity: 1 }, actor).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(settled, false, 'the reservation waits while another transaction holds the item row');
    await client.query('COMMIT');
    const reservation = await pending;
    assert.equal(reservation.reservation.status, 'active');
    await assert.rejects(
      client.query('UPDATE inventory_items SET qty_reserved = qty_on_hand + 1 WHERE id = $1', [bolts.id]),
      error => error.code === '23514',
      'the database itself refuses reserved > on hand',
    );
    await assert.rejects(
      client.query('UPDATE inventory_balances SET qty_on_hand = -1 WHERE item_id = $1', [bolts.id]),
      error => error.code === '23514',
    );
    assert.equal((await inventory.reconcile(A)).ok, true);
  });
});
