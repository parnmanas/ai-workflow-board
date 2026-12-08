import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createProject, createUser } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { encrypt } from '../dist/services/encryption.service.js';
import { TOOL_AUTHZ_TABLE } from '../dist/modules/mcp/shared/tool-authz-gate.js';
import { InventoryController } from '../dist/modules/inventory/inventory.controller.js';

// docs/inventory.md — REST · MCP · 내보내기의 계정 격리와 권한, XLSX 내용, Google Sheets(모의 fetch).

/** REST 작업 → MCP 도구. 화면 전용 작업은 사유와 함께 REST_ONLY 에 둔다. */
const REST_TO_MCP = {
  listItems: 'list_inventory', lookup: 'lookup_inventory_stock', createItem: 'save_inventory_item', item: 'get_inventory_item',
  updateItem: 'save_inventory_item', locations: 'list_inventory', createLocation: 'save_inventory_location', updateLocation: 'save_inventory_location',
  movement: 'record_inventory_movement', lend: 'lend_inventory_unit', giveBack: 'return_inventory_unit',
  reservations: 'list_inventory_reservations', reservation: 'list_inventory_reservations', reserve: 'reserve_inventory',
  release: 'update_inventory_reservation', consume: 'update_inventory_reservation', loans: 'list_inventory_reservations', history: 'list_inventory_history',
};
const REST_ONLY = {
  reconcile: '대사 보고는 관리 화면의 점검 도구다. 에이전트는 원장(list_inventory_history)을 읽는다.',
  exportOptions: '내보내기는 사람이 화면에서 고른다.',
  exportXlsx: '파일 내려받기는 브라우저 전송이다.',
  exportGoogle: '계정 Google 연결로 외부 문서를 만드는 일은 사람이 화면에서 한다.',
};
const SECRET_CLIENT = 'google-client-secret-fixture-value';
const SECRET_REFRESH = 'google-refresh-token-fixture-value';
const ACCESS_TOKEN = 'ya29.fixture-access-token';

/** XLSX(zip) 를 파일 이름 → 문자열로 푼다. 중앙 디렉터리를 읽는다. */
function unzip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'zip end record');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const method = buffer.readUInt16LE(offset + 10); const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28); const extra = buffer.readUInt16LE(offset + 30); const comment = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + size);
    files[name] = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    offset += 46 + nameLength + extra + comment;
  }
  return files;
}

test('Inventory REST, MCP and export: account isolation, permissions and secret-free files', { timeout: 240000 }, async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  const owner = await createUser(app, token, { name: 'inv-owner', role: 'admin' });
  const other = await createUser(app, token, { name: 'inv-other-admin', role: 'admin' });
  const reader = await createUser(app, token, { name: 'inv-reader', role: 'user' });
  const keeper = await createUser(app, token, { name: 'inv-keeper', role: 'user' });
  await ds.getRepository('User').update({ id: keeper.id }, { permissions: JSON.stringify(['inventory.manage']) });
  const mine = await createAccount(app, token, 'inv-mine', { ownerUserId: owner.id });
  const theirs = await createAccount(app, token, 'inv-theirs', { ownerUserId: other.id });
  const readerAccount = await createAccount(app, token, 'inv-reader', { ownerUserId: reader.id });
  const keeperAccount = await createAccount(app, token, 'inv-keeper', { ownerUserId: keeper.id });
  const project = await createProject(app, token, mine.id, { name: 'inv-http-project' });
  const auth = app.get(modules.AuthService);
  const sessions = new Map([owner, other, reader, keeper].map(u => [u.id, auth.createSession(u.id)]));
  const nativeFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = nativeFetch; });
  const call = async (path, { method = 'GET', body, user = owner, account = mine.id, headers = {}, raw = false } = {}) => {
    const response = await nativeFetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${sessions.get(user.id)}`, 'Content-Type': 'application/json', ...(account ? { 'X-Account-Id': account } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (raw) return { status: response.status, headers: response.headers, buffer: Buffer.from(await response.arrayBuffer()) };
    const text = await response.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
  };
  const post = (path, body, options = {}) => call(path, { method: 'POST', body: { idempotency_key: randomUUID(), ...body }, ...options });

  // 기본 데이터 — 소유자 계정에 위치 · 품목 · 재고 · 예약.
  const shelf = (await post('/inventory/locations', { code: 'SHELF-1', name: 'Shelf 1' })).body.location;
  const created = await post('/inventory/items', { sku: 'CBL-USB', name: 'USB-C cable', model: '1m braided', kind: 'quantity', unit: 'pcs' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const cable = created.body.item;
  const formula = (await post('/inventory/items', { sku: 'FORMULA', name: '=HYPERLINK("https://example.invalid","x")', kind: 'quantity' })).body.item;
  const camera = (await post('/inventory/items', { sku: 'CAM-01', name: 'Camera', model: 'A7 IV', kind: 'unit' })).body.item;
  assert.equal((await post('/inventory/movements', { kind: 'receive', item_id: cable.id, location_id: shelf.id, quantity: 20 })).status, 201);
  assert.equal((await post('/inventory/movements', { kind: 'receive', item_id: camera.id, location_id: shelf.id, serials: ['CAM-SN-1', 'CAM-SN-2'] })).status, 201);
  const reserved = await post('/inventory/reservations', { project_id: project.id, item_id: cable.id, quantity: 5, needed_by: '2026-12-31' });
  assert.equal(reserved.status, 201, JSON.stringify(reserved.body));
  assert.equal(reserved.body.link, `/inventory/reservations/${reserved.body.reservation.id}`);
  const foreignShelf = (await post('/inventory/locations', { code: 'F-1', name: 'Foreign shelf' }, { user: other, account: theirs.id })).body.location;
  const foreignItem = (await post('/inventory/items', { sku: 'FOREIGN-ONLY', name: 'Foreign widget', kind: 'quantity' }, { user: other, account: theirs.id })).body.item;
  await post('/inventory/movements', { kind: 'receive', item_id: foreignItem.id, location_id: foreignShelf.id, quantity: 3 }, { user: other, account: theirs.id });

  await t.test('REST idempotency: header and body keys replay the first result', async () => {
    const k = randomUUID();
    const body = { kind: 'receive', item_id: cable.id, location_id: shelf.id, quantity: 2 };
    const first = await call('/inventory/movements', { method: 'POST', body, headers: { 'Idempotency-Key': k } });
    const again = await call('/inventory/movements', { method: 'POST', body, headers: { 'Idempotency-Key': k } });
    assert.equal(first.status, 201); assert.equal(again.status, 201);
    assert.equal(again.body.replayed, true);
    assert.equal(again.body.operation_id, first.body.operation_id);
    assert.equal(again.body.item.qty_on_hand, 22);
    assert.equal((await call('/inventory/movements', { method: 'POST', body: { ...body, quantity: 3 }, headers: { 'Idempotency-Key': k } })).status, 409);
    assert.equal((await call('/inventory/movements', { method: 'POST', body })).status, 400, 'a key is required');
    assert.equal((await post('/inventory/movements', { kind: 'issue', item_id: cable.id, location_id: shelf.id, quantity: 18 })).status, 409, 'reserved stock is not issued');
  });

  await t.test('REST: other accounts are invisible, including to administrators', async () => {
    const asOther = { user: other, account: theirs.id };
    for (const path of [`/inventory/items/${cable.id}`, `/inventory/reservations/${reserved.body.reservation.id}`]) {
      assert.equal((await call(path, asOther)).status, 403, path);
      assert.equal((await call(path, { user: other, account: mine.id })).status, 403, `${path} with a forged account header`);
    }
    assert.equal((await call('/inventory/items', { user: other, account: mine.id })).status, 403);
    const list = await call('/inventory/items', asOther);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.items.map(i => i.sku), ['FOREIGN-ONLY']);
    assert.equal((await call('/inventory/lookup?q=CBL', asOther)).body.matches.length, 0);
    assert.equal((await call('/inventory/history', asOther)).body.entries.some(e => e.item_id === cable.id), false);
    assert.equal((await post('/inventory/movements', { kind: 'receive', item_id: cable.id, location_id: foreignShelf.id, quantity: 1, account_id: mine.id }, asOther)).status, 403, 'a forged body account_id is refused');
    assert.equal((await post('/inventory/movements', { kind: 'receive', item_id: cable.id, location_id: foreignShelf.id, quantity: 1 }, asOther)).status, 404, 'ids from another account are not found');
    assert.equal((await post(`/inventory/units/${randomUUID()}/lend`, { borrower: 'x' }, asOther)).status, 404);
    assert.equal((await post('/inventory/reservations', { project_id: project.id, item_id: foreignItem.id, quantity: 1 }, asOther)).status, 404, 'projects of another account are not reservable');
    assert.equal((await post(`/inventory/reservations/${reserved.body.reservation.id}/release`, {}, asOther)).status, 403);
    assert.equal((await call('/inventory/items')).body.items.some(i => i.sku === 'FOREIGN-ONLY'), false);
  });

  await t.test('REST: reads need account access, writes need inventory.manage', async () => {
    const asReader = { user: reader, account: readerAccount.id };
    assert.equal((await call('/inventory/items', asReader)).status, 200);
    assert.equal((await call('/inventory/reconcile', asReader)).status, 200);
    assert.equal((await post('/inventory/locations', { code: 'R', name: 'Reader shelf' }, asReader)).status, 403);
    assert.equal((await post('/inventory/items', { sku: 'R', name: 'Reader item', kind: 'quantity' }, asReader)).status, 403);
    assert.equal((await call(`/inventory/items/${cable.id}`, { method: 'PATCH', body: { idempotency_key: randomUUID(), revision: 0, name: 'x' }, ...asReader })).status, 403);
    assert.equal((await post('/inventory/export/google-sheets', {}, asReader)).status, 403);
    assert.equal((await call('/inventory/export/xlsx', { ...asReader, raw: true })).status, 200, 'XLSX export is a read');
    const asKeeper = { user: keeper, account: keeperAccount.id };
    const own = await post('/inventory/locations', { code: 'K', name: 'Keeper shelf' }, asKeeper);
    assert.equal(own.status, 201, 'a non-admin with inventory.manage can write in their own account');
    assert.equal((await call('/inventory/items', { user: keeper, account: mine.id })).status, 403, 'permission does not open other accounts');
  });

  await t.test('Dev link: project reservations, names and delete guard', async () => {
    const forProject = await call(`/inventory/reservations?project_id=${project.id}`);
    assert.deepEqual(forProject.body.reservations.map(r => [r.project_name, r.item.sku, r.remaining, r.link]), [[project.name, 'CBL-USB', 5, `/inventory/reservations/${reserved.body.reservation.id}`]]);
    const blocked = await call(`/projects/${project.id}`, { method: 'DELETE' });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.match(JSON.stringify(blocked.body), /inventory reservation/);
    assert.equal((await call(`/projects/${project.id}`)).status, 200, 'the project is still there');
  });

  await t.test('XLSX export contains this account only and no secrets', async () => {
    await ds.getRepository('Credential').save({ provider: 'google_oauth', name: 'Team Google', account_id: mine.id, agent_env: false, encrypted_data: encrypt(JSON.stringify({ client_id: 'fixture-client.apps.googleusercontent.com', client_secret: SECRET_CLIENT, refresh_token: SECRET_REFRESH })) });
    const file = await call('/inventory/export/xlsx', { raw: true });
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type'), /spreadsheetml/);
    assert.match(file.headers.get('content-disposition'), /attachment; filename="awb-inventory-\d{4}-\d{2}-\d{2}\.xlsx"/);
    const files = unzip(file.buffer);
    assert.deepEqual([...files['xl/workbook.xml'].matchAll(/<sheet name="([^"]+)"/g)].map(m => m[1]), ['Items', 'Stock by location', 'Locations', 'Equipment', 'Reservations', 'History']);
    const all = Object.values(files).join('\n');
    for (const value of ['CBL-USB', 'CAM-SN-2', project.name, 'SHELF-1']) assert.ok(all.includes(value), value);
    for (const value of ['FOREIGN-ONLY', 'Foreign shelf', SECRET_CLIENT, SECRET_REFRESH, 'fixture-client', owner.email]) assert.equal(all.includes(value), false, value);
    assert.equal(/<f>/.test(all), false, 'no formulas');
    assert.ok(files['xl/worksheets/sheet1.xml'].includes('t="inlineStr"><is><t xml:space="preserve">=HYPERLINK('), 'formula-looking text stays a string');
    const foreignFiles = unzip((await call('/inventory/export/xlsx', { user: other, account: theirs.id, raw: true })).buffer);
    const otherText = Object.values(foreignFiles).join('\n');
    assert.ok(otherText.includes('FOREIGN-ONLY'));
    assert.equal(otherText.includes('CBL-USB'), false);
  });

  await t.test('Google Sheets export reuses the account Google OAuth credential (mocked)', async () => {
    const options = await call('/inventory/export/options');
    assert.deepEqual(options.body.google.credentials.map(c => c.name), ['Team Google']);
    assert.equal(JSON.stringify(options.body).includes(SECRET_CLIENT) || JSON.stringify(options.body).includes(SECRET_REFRESH), false);
    const otherOptions = await call('/inventory/export/options', { user: other, account: theirs.id });
    assert.equal(otherOptions.body.google.connected, false);
    const missing = await post('/inventory/export/google-sheets', {}, { user: other, account: theirs.id });
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /XLSX/);
    const credentialId = options.body.google.credentials[0].id;
    assert.equal((await post('/inventory/export/google-sheets', { credential_id: credentialId }, { user: other, account: theirs.id })).status, 400, 'another account credential is not usable');
    // 에이전트에 노출되는 credential 은 쓰지 않는다.
    await ds.getRepository('Credential').save({ provider: 'google_oauth', name: 'Agent Google', account_id: theirs.id, agent_env: true, encrypted_data: encrypt(JSON.stringify({ client_id: 'a', client_secret: 'b', refresh_token: 'c' })) });
    assert.equal((await call('/inventory/export/options', { user: other, account: theirs.id })).body.google.connected, false);

    const requests = [];
    let tokenMode = 'ok';
    globalThis.fetch = async (url, init = {}) => {
      const target = new URL(String(url));
      if (target.hostname === '127.0.0.1') return nativeFetch(url, init);
      requests.push({ url: target.toString(), init });
      if (target.hostname === 'oauth2.googleapis.com') {
        return tokenMode === 'ok'
          ? Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600 })
          : Response.json({ error: 'invalid_grant', error_description: `Token ${SECRET_REFRESH} revoked` }, { status: 400 });
      }
      if (target.hostname === 'sheets.googleapis.com') {
        assert.equal(init.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
        return Response.json({ spreadsheetId: 'fixtureSpreadsheet_123', spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/fixtureSpreadsheet_123/edit' });
      }
      throw new Error(`unexpected request ${target}`);
    };
    const exported = await post('/inventory/export/google-sheets', {});
    assert.equal(exported.status, 201, JSON.stringify(exported.body));
    assert.equal(exported.body.url, 'https://docs.google.com/spreadsheets/d/fixtureSpreadsheet_123/edit');
    assert.deepEqual(exported.body.sheets.map(s => s.name), ['Items', 'Stock by location', 'Locations', 'Equipment', 'Reservations', 'History']);
    assert.equal(requests.length, 2, 'one token refresh and one create call for a small export');
    const tokenBody = new URLSearchParams(requests[0].init.body);
    assert.deepEqual([tokenBody.get('grant_type'), tokenBody.get('refresh_token')], ['refresh_token', SECRET_REFRESH]);
    const sheetBody = requests[1].init.body;
    assert.ok(requests[1].url.startsWith('https://sheets.googleapis.com/v4/spreadsheets'));
    for (const secret of [SECRET_CLIENT, SECRET_REFRESH, ACCESS_TOKEN, 'FOREIGN-ONLY']) assert.equal(sheetBody.includes(secret), false, secret);
    const created = JSON.parse(sheetBody);
    const itemRows = created.sheets[0].data[0].rowData.map(row => row.values.map(v => v.userEnteredValue ? Object.values(v.userEnteredValue)[0] : ''));
    assert.ok(itemRows.some(row => row[0] === 'CBL-USB'));
    const formulaCell = created.sheets[0].data[0].rowData.flatMap(row => row.values).find(v => v.userEnteredValue?.stringValue?.startsWith('=HYPERLINK'));
    assert.ok(formulaCell, 'formula-looking text is sent as stringValue');
    assert.equal(JSON.stringify(created).includes('formulaValue'), false);

    tokenMode = 'revoked';
    const revoked = await post('/inventory/export/google-sheets', {});
    assert.equal(revoked.status, 502);
    assert.equal(JSON.stringify(revoked.body).includes(SECRET_REFRESH), false, 'provider error text is not echoed');
    globalThis.fetch = nativeFetch;
  });

  await t.test('MCP tools: tiers, key account isolation and owner permission', async () => {
    const clients = [];
    t.after(async () => { for (const c of clients) await c.close().catch(() => {}); });
    const clientFor = async (account, scope) => {
      const host = await createAgent(app, token, account.id, { name: `inv-host-${scope}`, type: 'manager' });
      const key = await createApiKey(app, token, host.id, { scope, accountId: account.id, hostId: host.id });
      const client = new McpClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: key.raw_key });
      clients.push(client); await client.initialize(); return client;
    };
    const full = await clientFor(mine, 'full');
    const read = await clientFor(mine, 'read');
    const foreign = await clientFor(theirs, 'full');
    const readerKey = await clientFor(readerAccount, 'full');
    const ok = async (client, name, args) => {
      const result = await client.callTool(name, args);
      assert.ok(result && !result.isError, `${name}: ${JSON.stringify(result)}`);
      return result;
    };
    const denied = async (client, name, args, pattern) => {
      const result = await client.callTool(name, args);
      assert.equal(result?.isError, true, `${name}: ${JSON.stringify(result)}`);
      if (pattern) assert.match(JSON.stringify(result), pattern);
      return result;
    };

    const tools = (await full.listTools()).filter(tool => /inventory/.test(tool.name));
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...new Set(Object.values(REST_TO_MCP))].sort());
    for (const tool of tools) assert.equal(TOOL_AUTHZ_TABLE[tool.name], /^(get|list|lookup)_/.test(tool.name) ? 'caller' : 'full', tool.name);
    const methods = Object.getOwnPropertyNames(InventoryController.prototype).filter(name => Reflect.getMetadata('method', InventoryController.prototype[name]) !== undefined);
    assert.deepEqual(methods.sort(), [...Object.keys(REST_TO_MCP), ...Object.keys(REST_ONLY)].sort(), 'every REST route has an MCP tool or a stated reason');

    const lookup = await ok(read, 'lookup_inventory_stock', { q: 'usb' });
    assert.deepEqual(lookup.matches.map(m => [m.sku, m.on_hand, m.reserved, m.available, m.link]), [['CBL-USB', 22, 5, 17, `/inventory/items/${cable.id}`]]);
    assert.equal((await ok(read, 'list_inventory', {})).items.some(i => i.sku === 'FOREIGN-ONLY'), false);
    await ok(read, 'get_inventory_item', { item_id: cable.id });
    await ok(read, 'list_inventory_history', { item_id: cable.id, limit: 3 });
    await denied(read, 'record_inventory_movement', { idempotency_key: randomUUID(), kind: 'receive', item_id: cable.id, location_id: shelf.id, quantity: 1 });

    const k = randomUUID();
    const reserveArgs = { idempotency_key: k, project_id: project.id, item_id: cable.id, quantity: 2, requester: 'Voice request' };
    const viaMcp = await ok(full, 'reserve_inventory', reserveArgs);
    assert.equal(viaMcp.link, `/inventory/reservations/${viaMcp.reservation.id}`);
    assert.equal(viaMcp.reservation.requested_by, 'Voice request');
    const replay = await ok(full, 'reserve_inventory', reserveArgs);
    assert.deepEqual([replay.replayed, replay.reservation.id], [true, viaMcp.reservation.id]);
    await denied(full, 'reserve_inventory', { ...reserveArgs, quantity: 3 }, /idempotency_key/);
    await denied(full, 'reserve_inventory', { ...reserveArgs, idempotency_key: randomUUID(), quantity: 1000 }, /409/);
    await ok(full, 'update_inventory_reservation', { idempotency_key: randomUUID(), reservation_id: viaMcp.reservation.id, action: 'consume', quantity: 1, location_id: shelf.id });
    const loans = await ok(full, 'list_inventory_reservations', { project_id: project.id });
    assert.ok(Array.isArray(loans.loans));
    const units = (await ok(full, 'get_inventory_item', { item_id: camera.id })).units;
    await ok(full, 'lend_inventory_unit', { idempotency_key: randomUUID(), unit_id: units[0].id, borrower: 'Studio' });
    await ok(full, 'return_inventory_unit', { idempotency_key: randomUUID(), unit_id: units[0].id, location_id: shelf.id });
    const saved = await ok(full, 'save_inventory_item', { idempotency_key: randomUUID(), sku: 'MCP-ITEM', name: 'Created by agent', kind: 'quantity' });
    assert.equal(saved.entries[0].actor_type, 'agent');
    await ok(full, 'save_inventory_location', { idempotency_key: randomUUID(), code: 'MCP-LOC', name: 'Agent shelf' });
    await denied(full, 'save_inventory_item', { idempotency_key: randomUUID(), sku: 'SECRET', name: 'Router', kind: 'unit', description: 'password: hunter22' }, /400/);

    // 다른 계정의 키는 이 계정의 것을 읽지도 바꾸지도 못한다.
    await denied(foreign, 'get_inventory_item', { item_id: cable.id }, /not found in the caller account|404/);
    await denied(foreign, 'record_inventory_movement', { idempotency_key: randomUUID(), kind: 'receive', item_id: cable.id, location_id: shelf.id, quantity: 1 }, /not found in the caller account|404/);
    await denied(foreign, 'update_inventory_reservation', { idempotency_key: randomUUID(), reservation_id: viaMcp.reservation.id, action: 'release' }, /not found in the caller account|404/);
    await denied(foreign, 'reserve_inventory', { idempotency_key: randomUUID(), project_id: project.id, item_id: foreignItem.id, quantity: 1 }, /not found in the caller account|404/);
    assert.equal((await ok(foreign, 'lookup_inventory_stock', { q: 'CBL' })).matches.length, 0);
    assert.deepEqual((await ok(foreign, 'list_inventory_history', {})).entries.filter(e => e.item_id === cable.id), []);

    // 계정 소유자에게 inventory.manage 가 없으면 full 키라도 쓰지 못한다(읽기는 된다).
    await ok(readerKey, 'list_inventory', {});
    await denied(readerKey, 'save_inventory_location', { idempotency_key: randomUUID(), code: 'NO', name: 'Denied' }, /inventory\.manage/);
    await denied(readerKey, 'save_inventory_item', { idempotency_key: randomUUID(), sku: 'NO', name: 'Denied', kind: 'quantity' }, /inventory\.manage/);
    await denied(readerKey, 'reserve_inventory', { idempotency_key: randomUUID(), project_id: project.id, item_id: cable.id, quantity: 1 }, /not found in the caller account/);
    assert.equal((await call('/inventory/reconcile')).body.ok, true);
  });
});
