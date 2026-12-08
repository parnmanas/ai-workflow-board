import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createProject, createUser } from './helpers/fixtures.mjs';
import { InventoryService } from '../dist/modules/inventory/inventory.service.js';

// docs/inventory.md — 원장 계산, 음수 재고 방지, 멱등성, 개체 상태, 대사(reconcile), 비서용 조회·예약 진입점.
// 같은 파일이 SQLite(test.txt)와 Postgres(test-qa-pg.txt)에서 돈다.

const actor = { type: 'user', id: 'inventory-test-user', name: 'Inventory tester' };
const key = () => `test-${randomUUID()}`;

/** HttpException 상태 코드로 거절을 확인한다(메시지는 사람이 읽는 문장이라 고정하지 않는다). */
async function rejects(promise, status, message = '') {
  await assert.rejects(promise, error => {
    const actual = typeof error?.getStatus === 'function' ? error.getStatus() : error?.status;
    assert.equal(actual, status, `${message} expected ${status}, got ${actual}: ${error?.message}`);
    return true;
  });
}

test('Inventory ledger: balances, guards, idempotency, units and reconciliation', { timeout: 180000 }, async t => {
  const { app, modules } = await bootApp();
  t.after(() => closeTestApp(app));
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  const inventory = app.get(InventoryService);
  const owner = await createUser(app, token, { name: 'inventory-owner', role: 'admin' });
  const stranger = await createUser(app, token, { name: 'inventory-stranger', role: 'admin' });
  const mine = await createAccount(app, token, 'inventory-mine', { ownerUserId: owner.id });
  const theirs = await createAccount(app, token, 'inventory-theirs', { ownerUserId: stranger.id });
  const project = await createProject(app, token, mine.id, { name: 'inventory-project' });
  const foreignProject = await createProject(app, token, theirs.id, { name: 'inventory-foreign' });
  const A = mine.id;
  const entriesCount = () => ds.getRepository('InventoryLedgerEntry').countBy({ account_id: A });
  const item = async id => (await inventory.itemSummary(A, id));

  const shelf = (await inventory.createLocation(A, { idempotency_key: key(), code: 'SH-1', name: 'Shelf 1' }, actor)).location;
  const cabinet = (await inventory.createLocation(A, { idempotency_key: key(), code: 'CAB-2', name: 'Cabinet 2' }, actor)).location;
  const created = await inventory.createItem(A, { idempotency_key: key(), sku: 'RES-10K', name: '10k resistor', model: 'RC0603', kind: 'quantity', unit: 'pcs', reorder_point: 3 }, actor);
  const resistor = created.item;
  assert.equal(resistor.available, 0);
  assert.equal(resistor.link, `/inventory/items/${resistor.id}`);
  assert.equal(created.entries[0].kind, 'item_created');

  await t.test('quantity movements keep item, location and ledger balances equal', async () => {
    const receive = await inventory.recordMovement(A, { idempotency_key: key(), kind: 'receive', item_id: resistor.id, location_id: shelf.id, quantity: 10 }, actor);
    assert.equal(receive.item.qty_on_hand, 10);
    assert.deepEqual(receive.entries.map(e => [e.kind, e.on_hand_delta, e.location_on_hand_after, e.item_on_hand_after]), [['receive', 10, 10, 10]]);
    await inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: resistor.id, location_id: shelf.id, quantity: 3, note: 'Bench repair' }, actor);
    const move = await inventory.recordMovement(A, { idempotency_key: key(), kind: 'move', item_id: resistor.id, location_id: shelf.id, to_location_id: cabinet.id, quantity: 2 }, actor);
    assert.deepEqual(move.entries.map(e => [e.kind, e.on_hand_delta, e.location_on_hand_after]), [['move_out', -2, 5], ['move_in', 2, 2]]);
    assert.equal(move.item.qty_on_hand, 7, 'a move does not change the item total');
    const count = await inventory.recordMovement(A, { idempotency_key: key(), kind: 'stocktake', item_id: resistor.id, location_id: cabinet.id, counted_quantity: 1 }, actor);
    assert.deepEqual(count.entries.map(e => [e.kind, e.on_hand_delta, e.counted_qty, e.location_on_hand_after]), [['adjust', -1, 1, 1]]);
    const detail = await inventory.getItem(A, resistor.id);
    assert.equal(detail.item.qty_on_hand, 6);
    assert.deepEqual(detail.balances.map(b => [b.code, b.qty_on_hand]), [['SH-1', 5], ['CAB-2', 1]]);
    const seqs = detail.history.filter(e => e.item_seq > 0).map(e => e.item_seq).reverse();
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'item_seq follows the item stock version');
    assert.equal(new Set(seqs).size, seqs.length - 1, 'only the two move lines share one stock version');
  });

  await t.test('available stock never goes negative', async () => {
    const before = await entriesCount();
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: resistor.id, location_id: cabinet.id, quantity: 2 }, actor), 409, 'more than the location holds');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: resistor.id, location_id: shelf.id, quantity: 7 }, actor), 409, 'more than on hand');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'move', item_id: resistor.id, location_id: cabinet.id, to_location_id: shelf.id, quantity: 5 }, actor), 409, 'move more than the source');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: resistor.id, location_id: shelf.id, quantity: 0 }, actor), 400, 'zero quantity');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: resistor.id, location_id: shelf.id, quantity: -1 }, actor), 400, 'negative quantity');

    const reserved = await inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: resistor.id, quantity: 4, needed_by: '2026-12-31' }, actor);
    assert.equal(reserved.reservation.status, 'active');
    assert.equal(reserved.item.available, 2);
    assert.equal(reserved.reservation.link, `/inventory/reservations/${reserved.reservation.id}`);
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: resistor.id, location_id: shelf.id, quantity: 3 }, actor), 409, 'reserved stock cannot be issued');
    await rejects(inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: resistor.id, quantity: 3 }, actor), 409, 'over-reservation');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'stocktake', item_id: resistor.id, location_id: shelf.id, counted_quantity: 2 }, actor), 409, 'count below reserved');
    // 실패한 요청은 원장 · 집계 어디에도 남지 않는다.
    assert.equal(await entriesCount(), before + 1);
    assert.equal((await item(resistor.id)).qty_on_hand, 6);
    assert.equal((await item(resistor.id)).qty_reserved, 4);

    const used = await inventory.consumeReservation(A, reserved.reservation.id, { idempotency_key: key(), quantity: 2, location_id: shelf.id }, actor);
    assert.deepEqual([used.reservation.remaining, used.reservation.consumed_qty, used.reservation.status], [2, 2, 'active']);
    assert.deepEqual([used.item.qty_on_hand, used.item.qty_reserved, used.item.available], [4, 2, 2]);
    await rejects(inventory.consumeReservation(A, reserved.reservation.id, { idempotency_key: key(), quantity: 3, location_id: shelf.id }, actor), 409, 'consume more than remaining');
    const released = await inventory.releaseReservation(A, reserved.reservation.id, { idempotency_key: key() }, actor);
    assert.deepEqual([released.reservation.remaining, released.reservation.released_qty, released.reservation.status], [0, 2, 'fulfilled']);
    assert.equal(released.item.available, 4);
    await rejects(inventory.releaseReservation(A, reserved.reservation.id, { idempotency_key: key() }, actor), 409, 'closed reservations stay closed');
    assert.equal((await item(resistor.id)).low_stock, false);
    await inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: resistor.id, location_id: shelf.id, quantity: 1 }, actor);
    assert.equal((await item(resistor.id)).low_stock, true, 'available at or below the reorder point is low stock');
  });

  await t.test('idempotency keys replay the first result and reject a different request', async () => {
    const k = key();
    const body = { idempotency_key: k, kind: 'receive', item_id: resistor.id, location_id: cabinet.id, quantity: 5 };
    const first = await inventory.recordMovement(A, body, actor);
    const before = await entriesCount();
    const again = await inventory.recordMovement(A, body, actor);
    assert.equal(again.replayed, true);
    assert.equal(again.operation_id, first.operation_id);
    assert.deepEqual(again.entries.map(e => e.id), first.entries.map(e => e.id));
    assert.equal(await entriesCount(), before, 'a retry writes nothing');
    assert.equal((await item(resistor.id)).qty_on_hand, 8);
    await rejects(inventory.recordMovement(A, { ...body, quantity: 6 }, actor), 409, 'same key, different quantity');
    await rejects(inventory.recordMovement(A, { ...body, kind: 'issue' }, actor), 409, 'same key, different kind');
    await rejects(inventory.recordMovement(A, { ...body, idempotency_key: 'short' }, actor), 400, 'too short key');
    // 같은 키라도 다른 계정의 요청은 서로 무관하다.
    const theirsLocation = await inventory.createLocation(theirs.id, { idempotency_key: k, code: 'X', name: 'Elsewhere' }, actor);
    assert.equal(theirsLocation.replayed, false);
    // 동시에 같은 키로 보낸 요청은 하나만 적용된다.
    const k2 = key();
    const concurrent = await Promise.all([0, 1, 2].map(() => inventory.recordMovement(A, { ...body, idempotency_key: k2 }, actor)));
    assert.equal(new Set(concurrent.map(r => r.operation_id)).size, 1);
    assert.equal(concurrent.filter(r => !r.replayed).length, 1);
    assert.equal((await item(resistor.id)).qty_on_hand, 13);
  });

  await t.test('concurrent reservations cannot over-reserve', async () => {
    const start = await item(resistor.id);
    assert.equal(start.available, 13);
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () =>
      inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: resistor.id, quantity: 4 }, actor)));
    const won = attempts.filter(a => a.status === 'fulfilled');
    assert.equal(won.length, 3, 'only floor(13 / 4) reservations fit');
    for (const lost of attempts.filter(a => a.status === 'rejected')) assert.equal(lost.reason.getStatus(), 409);
    const after = await item(resistor.id);
    assert.deepEqual([after.qty_reserved, after.available], [12, 1]);
    for (const r of won) await inventory.releaseReservation(A, r.value.reservation.id, { idempotency_key: key() }, actor);
  });

  const scope = await inventory.createItem(A, { idempotency_key: key(), sku: 'SCOPE-1', name: 'Oscilloscope', model: 'DS1054Z', kind: 'unit', category: 'Test equipment' }, actor);
  const scopeId = scope.item.id;

  await t.test('unit items track every serial through reserve, lend, return and retire', async () => {
    const received = await inventory.recordMovement(A, { idempotency_key: key(), kind: 'receive', item_id: scopeId, location_id: shelf.id, serials: ['SN-001', 'SN-002', 'SN-003'] }, actor);
    assert.equal(received.item.qty_on_hand, 3);
    assert.deepEqual(received.entries.map(e => e.location_on_hand_after), [1, 2, 3]);
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'receive', item_id: scopeId, location_id: shelf.id, serials: ['SN-002'] }, actor), 409, 'duplicate serial');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'issue', item_id: scopeId, location_id: shelf.id, quantity: 1 }, actor), 400, 'units are not issued by quantity');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'receive', item_id: resistor.id, location_id: shelf.id, serials: ['X'] }, actor), 400, 'quantity items have no serials');
    let detail = await inventory.getItem(A, scopeId);
    const bySerial = Object.fromEntries(detail.units.map(u => [u.serial, u]));

    const reservation = (await inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: scopeId, quantity: 2 }, actor)).reservation;
    assert.deepEqual(reservation.units.map(u => u.serial), ['SN-001', 'SN-002'], 'auto-pick takes free units in serial order');
    await rejects(inventory.reserve(A, { idempotency_key: key(), project_id: project.id, item_id: scopeId, unit_ids: [bySerial['SN-001'].id] }, actor), 409, 'a unit belongs to one reservation');
    await rejects(inventory.lendUnit(A, bySerial['SN-001'].id, { idempotency_key: key(), borrower: 'Field team' }, actor), 409, 'reserved unit needs its reservation');
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'retire', item_id: scopeId, unit_ids: [bySerial['SN-002'].id] }, actor), 409, 'reserved unit cannot be retired');

    const free = await inventory.lendUnit(A, bySerial['SN-003'].id, { idempotency_key: key(), borrower: 'Lab B', due_at: '2026-12-20' }, actor);
    assert.deepEqual([free.unit.status, free.unit.borrower, free.unit.location_id], ['lent', 'Lab B', null]);
    assert.deepEqual([free.item.qty_on_hand, free.item.qty_lent, free.item.qty_reserved, free.item.available], [2, 1, 2, 0]);
    await rejects(inventory.lendUnit(A, bySerial['SN-003'].id, { idempotency_key: key(), borrower: 'Lab C' }, actor), 409, 'already lent');

    const forProject = await inventory.lendUnit(A, bySerial['SN-001'].id, { idempotency_key: key(), borrower: 'Project bench', reservation_id: reservation.id }, actor);
    assert.equal(forProject.entries[0].project_id, project.id);
    assert.equal(forProject.entries[0].reserved_delta, -1);
    const loans = await inventory.listLoans(A);
    assert.deepEqual(loans.loans.map(l => [l.serial, l.project_name]).sort(), [['SN-001', project.name], ['SN-003', null]]);
    const partly = await inventory.reservationDetail(A, reservation.id);
    assert.deepEqual([partly.reservation.remaining, partly.reservation.consumed_qty], [1, 1]);

    const released = await inventory.releaseReservation(A, reservation.id, { idempotency_key: key() }, actor);
    assert.equal(released.reservation.status, 'fulfilled');
    await inventory.recordMovement(A, { idempotency_key: key(), kind: 'retire', item_id: scopeId, unit_ids: [bySerial['SN-002'].id], note: 'Broken screen' }, actor);
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'retire', item_id: scopeId, unit_ids: [bySerial['SN-003'].id] }, actor), 409, 'lent unit cannot be retired');
    const back = await inventory.returnUnit(A, bySerial['SN-003'].id, { idempotency_key: key(), location_id: cabinet.id }, actor);
    assert.deepEqual([back.unit.status, back.unit.location_id, back.entries[0].counterparty], ['in_stock', cabinet.id, 'Lab B']);
    await rejects(inventory.returnUnit(A, bySerial['SN-003'].id, { idempotency_key: key(), location_id: cabinet.id }, actor), 409, 'not lent any more');
    const moved = await inventory.recordMovement(A, { idempotency_key: key(), kind: 'move', item_id: scopeId, unit_ids: [bySerial['SN-003'].id], to_location_id: shelf.id }, actor);
    assert.deepEqual(moved.entries.map(e => [e.kind, e.unit_id]), [['move_out', bySerial['SN-003'].id], ['move_in', bySerial['SN-003'].id]]);
    detail = await inventory.getItem(A, scopeId);
    assert.deepEqual(detail.units.map(u => [u.serial, u.status]).sort(), [['SN-001', 'lent'], ['SN-002', 'retired'], ['SN-003', 'in_stock']]);
    assert.deepEqual([detail.item.qty_on_hand, detail.item.qty_lent, detail.item.qty_reserved], [1, 1, 0]);
    await rejects(inventory.updateItem(A, scopeId, { idempotency_key: key(), revision: detail.item.revision, archived: true }, actor), 409, 'stocked or lent items stay active');
  });

  await t.test('ledger reconciles with every stored balance', async () => {
    const result = await inventory.reconcile(A);
    assert.equal(result.ok, true, JSON.stringify(result.mismatches));
    assert.ok(result.checked.items >= 2 && result.checked.units === 3);
    // 원장 밖에서 집계를 바꾸면 대사가 찾아낸다.
    await ds.getRepository('InventoryItem').update({ id: resistor.id }, { qty_on_hand: 999 });
    const broken = await inventory.reconcile(A);
    assert.equal(broken.ok, false);
    assert.ok(broken.mismatches.some(m => m.id === resistor.id && m.field === 'qty_on_hand' && m.expected === 13));
    await ds.getRepository('InventoryItem').update({ id: resistor.id }, { qty_on_hand: 13 });
    assert.equal((await inventory.reconcile(A)).ok, true);
    const history = await inventory.history(A, { item_id: resistor.id, limit: 5 });
    assert.equal(history.entries.length, 5);
    assert.equal(history.next_offset, 5);
    assert.ok(history.entries.every(e => e.item_sku === 'RES-10K'));
  });

  await t.test('accounts never see or touch each other\'s inventory', async () => {
    await rejects(inventory.getItem(theirs.id, resistor.id), 404);
    await rejects(inventory.recordMovement(theirs.id, { idempotency_key: key(), kind: 'receive', item_id: resistor.id, location_id: shelf.id, quantity: 1 }, actor), 404);
    await rejects(inventory.reserve(A, { idempotency_key: key(), project_id: foreignProject.id, item_id: resistor.id, quantity: 1 }, actor), 404, 'other account project');
    await rejects(inventory.reservationDetail(theirs.id, (await inventory.listReservations(A, { status: 'all' })).reservations[0].id), 404);
    assert.equal((await inventory.listItems(theirs.id, {})).items.length, 0);
    assert.equal((await inventory.history(theirs.id, {})).entries.every(e => e.item_id === null), true);
    assert.equal((await inventory.lookupStock(theirs.id, { q: 'RES' })).matches.length, 0);
    assert.equal((await inventory.reconcile(theirs.id)).checked.items, 0);
  });

  await t.test('secrets and invalid text are rejected before saving', async () => {
    await rejects(inventory.createItem(A, { idempotency_key: key(), sku: 'ROUTER', name: 'Router', kind: 'unit', description: 'admin password: hunter2' }, actor), 400);
    await rejects(inventory.createItem(A, { idempotency_key: key(), sku: 'ROUTER', name: 'Router', kind: 'unit', description: '관리자 비밀번호: 1234' }, actor), 400);
    await rejects(inventory.recordMovement(A, { idempotency_key: key(), kind: 'receive', item_id: resistor.id, location_id: shelf.id, quantity: 1, note: `token=${'ghp'}_${'x'.repeat(30)}` }, actor), 400);
    await rejects(inventory.createItem(A, { idempotency_key: key(), sku: 'RES-10K', name: 'Duplicate', kind: 'quantity' }, actor), 409, 'duplicate SKU');
    await rejects(inventory.createLocation(A, { idempotency_key: key(), code: 'SH-1', name: 'Again' }, actor), 409, 'duplicate code');
  });

  await t.test('Assistant entry points: read-only lookup and idempotent project reservation', async () => {
    const operations = await ds.getRepository('InventoryOperation').countBy({ account_id: A });
    for (const q of ['res-10k', 'RC0603', 'resistor', 'SN-003', 'SH-1', 'Shelf']) {
      const found = await inventory.lookupStock(A, { q });
      assert.ok(found.matches.length >= 1, q);
    }
    const bySku = (await inventory.lookupStock(A, { q: 'RES-10K' })).matches[0];
    assert.deepEqual([bySku.on_hand, bySku.reserved, bySku.available, bySku.link], [13, 0, 13, `/inventory/items/${resistor.id}`]);
    assert.ok(bySku.locations.some(l => l.code === 'SH-1'));
    assert.equal((await inventory.lookupStock(A, { q: '100%_' })).matches.length, 0, 'LIKE wildcards are literal');
    await rejects(inventory.lookupStock(A, { q: '' }), 400);
    assert.equal(await ds.getRepository('InventoryOperation').countBy({ account_id: A }), operations, 'lookup creates no record');

    const reader = { type: 'user', id: 'reader', name: 'Reader', role: 'user', permissions: [] };
    const manager = { type: 'agent', id: 'assistant', name: 'Assistant', role: 'user', permissions: ['inventory.manage'] };
    const body = { idempotency_key: key(), project_id: project.id, item_id: resistor.id, quantity: 2, requester: 'Kim (voice request)' };
    await rejects(inventory.requestReservation(A, reader, body), 403, 'no inventory.manage');
    const first = await inventory.requestReservation(A, manager, body);
    assert.equal(first.link, `/inventory/reservations/${first.reservation.id}`);
    assert.equal(first.reservation.requested_by, 'Kim (voice request)');
    assert.equal(first.reservation.created_by, 'Assistant');
    const retry = await inventory.requestReservation(A, manager, body);
    assert.deepEqual([retry.replayed, retry.reservation.id, retry.link], [true, first.reservation.id, first.link]);
    assert.equal((await item(resistor.id)).qty_reserved, 2, 'the retry reserved nothing more');
    await rejects(inventory.requestReservation(A, manager, { ...body, quantity: 3 }), 409, 'same key, different request');
    await rejects(inventory.requestReservation(A, manager, { ...body, idempotency_key: key(), quantity: 12 }), 409, 'not enough available');
    await rejects(inventory.requestReservation(theirs.id, manager, { ...body, idempotency_key: key() }), 404, 'other account');
  });
});
