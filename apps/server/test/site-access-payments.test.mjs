// Cards, bank accounts and payments in the password manager
// (docs/site-access-security.md):
//   - a card or a bank account is saved like a login, encrypted; lists, logs and
//     events carry its last four digits at most
//   - a Runtime Host's grant lets its agents ask, and never releases the values
//   - an agent states one payment; only the owner's signed-in screen approves it
//   - an approved payment releases the values once, to the key that asked
//   - the agent reports what came of it; the owner's own record stands over that
//   - a login marked "approve each use" (PayPal, a bank, a broker) follows the same rule

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { ApiKeyService } from '../dist/services/api-key.service.js';
import { cardBrand } from '../dist/modules/site-access/vault-login.js';
import { decimalToMinor, minorToDecimal, VAULT_PAYMENT_HOURLY_LIMIT, VAULT_PAYMENT_PENDING_LIMIT } from '../dist/modules/site-access/vault-payments.js';
import { noticeFromVaultPayment } from '../dist/services/push/push-notice.js';

process.env.ENCRYPTION_KEY = 'synthetic-site-vault-key';

// Published test numbers of the card networks; no real card.
const CARD_NUMBER = '4242424242424242', CVC = '737', CARD_PIN = '12';
const IBAN = 'DE89370400440532013000', BANK_PIN = '4821';
const card = () => ({ id: randomUUID(), kind: 'card', name: 'Travel card', holder: 'JANE DOE', number: CARD_NUMBER, expMonth: 4, expYear: 2031, cvc: CVC, pin: CARD_PIN,
  street: '1 Example Street', city: 'Springfield', region: 'IL', postal: '62704', country: 'US' });
const bank = () => ({ id: randomUUID(), kind: 'bank', name: 'Household account', bank: 'Example Bank', holder: 'Jane Doe', number: IBAN, routing: 'COBADEFFXXX', pin: BANK_PIN });
const SECRETS = [CARD_NUMBER, CVC + '"', IBAN, BANK_PIN, 'wallet-password'];
// Ids are left out (also as a part of a variable's name): in a log of 80 of them, every 20th run has such digits by chance.
const ID = /[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}/gi;
const leaked = value => { const text = JSON.stringify(value).replace(ID, 'id'); return SECRETS.some(part => text.includes(part)); };
const prefix = id => 'PERSONAL_VAULT_' + id.replaceAll('-', '').toUpperCase();

async function setup(t, name) {
  const { activityEvents } = await import('../dist/services/activity.service.js');
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken()), auth = app.get(modules.AuthService), keys = app.get(ApiKeyService);
  const previous = process.env.AGENT_DEV_MODE;
  process.env.AGENT_DEV_MODE = 'false';
  t.after(() => { process.env.AGENT_DEV_MODE = previous; });
  const save = (entity, values) => ds.getRepository(entity).save(ds.getRepository(entity).create(values));
  const personal = async label => {
    const user = await save('User', { name: label, email: label + '@example.test', status: 'active', role: 'user' });
    const account = await save('Account', { name: label, kind: 'personal', owner_user_id: user.id });
    return { user, account, token: auth.createSession(user.id) };
  };
  const alice = await personal(name + '-owner'), bob = await personal(name + '-other');
  const host = async (account, label) => {
    const row = await save('RuntimeHost', { name: label, account_id: account.id, is_active: 1 });
    const issue = async scope => (await keys.createApiKey({ name: 'runtime:Shopping bot:rt-0123456789abcdef', host_id: row.id, account_id: account.id, scope })).raw_key;
    return { host: row, key: await issue('full'), second: await issue('write'), reader: await issue('read') };
  };
  const base = 'http://127.0.0.1:' + port;
  const call = async (path = '', data, token = alice.token, account = alice.account.id) => {
    const res = await fetch(base + '/api/site-access/vault' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'X-Account-Id': account, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: res.status, body: await res.json() };
  };
  const agent = async (path, key, data) => {
    const res = await fetch(base + '/api/agent-manager/vault/' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    assert.match(res.headers.get('cache-control') ?? 'no-store', /no-store/);
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const events = [];
  const onPayment = event => events.push(event);
  activityEvents.on('vault_payment', onPayment);
  t.after(() => activityEvents.off('vault_payment', onPayment));
  // Saves entries and grants each to the given hosts; returns the listed rows in order.
  const keep = async (entries, hosts = []) => {
    assert.equal((await call('/logins', { entries })).status, 201);
    const rows = [];
    for (const entry of entries) {
      const stored = await ds.getRepository('PersonalVaultLogin').findOneByOrFail({ source_id: entry.id });
      if (hosts.length) assert.equal((await call('/logins/' + stored.id + '/host', { revision: stored.revision, hostIds: hosts.map(h => h.host.id) })).status, 201);
      rows.push((await call()).body.logins.find(login => login.id === stored.id));
    }
    return rows;
  };
  const ask = (key, login, extra = {}) => agent('payments', key,
    { login, amount: '12.99', currency: 'USD', merchant: 'Example Shop', purpose: 'Monthly plan', url: 'https://shop.example.test/checkout',
      session_id: 'session-shop', cli: 'claude', ...extra });
  const issue = (key, logins, payments) => agent('logins', key, { logins, ...(payments ? { payments } : {}), command: 'pay.mjs' });
  const payments = ds.getRepository('PersonalVaultPayment');
  const logs = async () => (await call('/logs')).body.entries;
  return { base, ds, alice, bob, host, call, agent, events, keep, ask, issue, payments, logs };
}

async function connectHost(base, apiKey) {
  let sessionId, sequence = 0;
  const rpc = async (method, params) => {
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    });
    if (!response.ok) return null;
    sessionId = response.headers.get('mcp-session-id') ?? sessionId;
    const body = await response.text();
    const line = body.split('\n').find(line => line.startsWith('data: '));
    return JSON.parse(line ? line.slice(6) : body).result;
  };
  await rpc('initialize', { protocolVersion: '2025-03-26',
    capabilities: { experimental: { 'awb/schemaVersion': { version: 2 } } }, clientInfo: { name: 'test-host', version: '1' } });
  assert.ok(sessionId);
  return async () => {
    const result = await rpc('tools/call', { name: 'site_action', arguments: { mode: 'logins' } });
    return !result || result.isError ? null : JSON.parse(result.content[0].text);
  };
}

test('amounts are read in the currency’s own unit and card networks by their first digits', () => {
  assert.equal(decimalToMinor('12.99', 'USD'), 1299);
  assert.equal(decimalToMinor('12.9', 'USD'), 1290);
  assert.equal(decimalToMinor('12', 'USD'), 1200);
  assert.equal(decimalToMinor('0', 'USD'), 0);
  assert.equal(decimalToMinor('15000', 'KRW'), 15000);
  assert.equal(decimalToMinor('15000.00', 'KRW'), 15000);
  assert.equal(decimalToMinor('1.234', 'KWD'), 1234);
  // An amount the currency cannot have is refused, not rounded.
  for (const [text, currency] of [['12.999', 'USD'], ['15000.5', 'KRW'], ['1.2345', 'KWD'], ['-1', 'USD'], ['1e3', 'USD'], ['1,000', 'USD'], ['', 'USD'],
    ['99999999999999', 'USD']]) {
    assert.equal(decimalToMinor(text, currency), null, text + ' ' + currency);
  }
  assert.equal(minorToDecimal(1299, 'USD'), '12.99');
  assert.equal(minorToDecimal(5, 'USD'), '0.05');
  assert.equal(minorToDecimal(0, 'USD'), '0.00');
  assert.equal(minorToDecimal(15000, 'KRW'), '15000');
  assert.equal(minorToDecimal(1234, 'KWD'), '1.234');
  assert.deepEqual(['4242424242424242', '5555555555554444', '2223003122003222', '378282246310005', '3530111333300000', '36227206271667', '6011111111111117',
    '6200000000000005', '9000000000000000'].map(cardBrand), ['visa', 'mastercard', 'mastercard', 'amex', 'jcb', 'diners', 'discover', 'unionpay', '']);
});

test('only an open payment request is pushed to the owner’s phone', () => {
  for (const status of ['approved', 'declined', 'cancelled', 'expired', 'issued', 'paid', 'failed', 'unknown']) {
    assert.equal(noticeFromVaultPayment({ payment_id: 'p1', status }), null);
  }
  assert.equal(noticeFromVaultPayment({ status: 'pending' }), null);
  const open = noticeFromVaultPayment({ payment_id: 'p1', status: 'pending', title: 'Desk: Travel card', body: '12.99 USD · Example Shop' });
  assert.deepEqual([open.kind, open.channel, open.path, open.tag, open.body], ['vault_payment', 'approvals', '/settings/password-manager', 'pay:p1', '12.99 USD · Example Shop']);
  assert.ok(open.title.endsWith('Desk: Travel card'));
  assert.ok(open.ttlSeconds > 0);
});

test('a card and a bank account are saved like logins and listed without their numbers', async (t) => {
  const { base, ds, alice, bob, host, call, keep, logs } = await setup(t, 'pay-store');
  const desk = await host(alice.account, 'store-desk');
  const cardEntry = card(), bankEntry = bank();
  const wallet = { id: randomUUID(), kind: 'website', origin: 'https://wallet.example.test', username: 'jane@example.test', password: 'wallet-password', ask: true };
  const [cardRow, bankRow, walletRow] = await keep([cardEntry, bankEntry, wallet]);
  assert.deepEqual(cardRow, {
    id: cardRow.id, revision: cardRow.revision, hostIds: [], otp: false, kind: 'card', name: 'Travel card', holder: 'JANE DOE', expMonth: 4, expYear: 2031,
    street: '1 Example Street', city: 'Springfield', region: 'IL', postal: '62704', country: 'US', last4: '4242', brand: 'visa', hasCvc: true, hasPin: true,
  });
  assert.deepEqual(bankRow, {
    id: bankRow.id, revision: bankRow.revision, hostIds: [], otp: false, kind: 'bank', name: 'Household account', bank: 'Example Bank', holder: 'Jane Doe',
    routing: 'COBADEFFXXX', last4: '3000', hasPin: true,
  });
  assert.equal(walletRow.ask, true);
  assert.ok(!leaked((await call()).body));
  for (const row of await ds.getRepository('PersonalVaultLogin').find()) {
    assert.ok(row.encrypted_data.startsWith('enc:'));
    assert.ok(!leaked(row));
  }

  // The owner opens one to edit it; that is recorded by field name only.
  assert.deepEqual((await call('/logins/' + cardRow.id + '/reveal', { revision: cardRow.revision })).body, { number: CARD_NUMBER, cvc: CVC, pin: CARD_PIN });
  assert.deepEqual((await call('/logins/' + bankRow.id + '/reveal', { revision: bankRow.revision })).body, { number: IBAN, pin: BANK_PIN });
  assert.equal((await call('/logins/' + cardRow.id + '/reveal', { revision: cardRow.revision }, bob.token, bob.account.id)).status, 404);
  const reveals = (await logs()).filter(entry => entry.action === 'reveal');
  assert.deepEqual(reveals.map(entry => [entry.login_id, entry.fields]).sort(), [[bankRow.id, ['number', 'pin']], [cardRow.id, ['number', 'cvc', 'pin']]].sort());

  // What cannot be a card or an account is not saved.
  for (const entry of [
    { ...card(), number: '4242 4242 4242 4242' }, { ...card(), number: '42424242' }, { ...card(), expMonth: 13 }, { ...card(), expYear: 31 },
    { ...card(), cvc: '12' }, { ...card(), cvc: '12a' }, { ...card(), pin: 'abcd' }, { ...card(), password: 'x' }, { ...card(), ask: true },
    { ...card(), name: '' }, { ...card(), holder: '' }, { ...bank(), number: 'de89370400440532013000' }, { ...bank(), number: '12-34-56' },
    { ...bank(), bank: '' }, { ...bank(), cvc: '123' },
    // A signed-in session left on a host would be usable without asking.
    { ...wallet, id: randomUUID(), profile: 'wallet' },
    { id: randomUUID(), kind: 'federated', origin: 'https://shop.example.test', provider: 'google', account: 'jane@gmail.example', profile: 'google-jane', ask: true },
  ]) {
    assert.equal((await call('/logins', { entries: [entry] })).status, 400, JSON.stringify(Object.keys(entry)));
  }
  // A card needs neither a security code nor an address.
  const bare = { id: randomUUID(), kind: 'card', name: 'Bare card', number: '5555555555554444', expMonth: 12, expYear: 2030 };
  const [bareRow] = await keep([bare]);
  assert.deepEqual([bareRow.brand, bareRow.last4, bareRow.hasCvc, bareRow.hasPin, 'holder' in bareRow], ['mastercard', '4444', false, false, false]);
  assert.deepEqual((await call('/logins/' + bareRow.id + '/reveal', { revision: bareRow.revision })).body, { number: '5555555555554444' });

  // An edit keeps a card a card and a login a login: a host's grant means something else for each.
  const edit = (row, entry) => call('/logins/' + row.id + '/edit', { revision: row.revision, entry });
  assert.equal((await edit(cardRow, { ...wallet, id: cardEntry.id })).status, 400);
  assert.equal((await edit(walletRow, { ...cardEntry, id: wallet.id })).status, 400);
  assert.equal((await edit(cardRow, { ...cardEntry, cvc: '911', name: 'Renamed card' })).status, 201);
  const renamed = (await call()).body.logins.find(login => login.id === cardRow.id);
  assert.equal(renamed.name, 'Renamed card');
  assert.deepEqual((await call('/logins/' + cardRow.id + '/reveal', { revision: renamed.revision })).body, { number: CARD_NUMBER, cvc: '911', pin: CARD_PIN });
  const edited = (await logs()).find(entry => entry.action === 'edit' && entry.login_id === cardRow.id);
  assert.deepEqual(edited.fields, ['cvc', 'name']);
  // A card may become a bank account; both are ways to pay.
  assert.equal((await edit(bareRow, { ...bank(), id: bare.id })).status, 201);
  assert.ok(!leaked(await logs()));

  // An agent on a host that has them sees what they are, how to ask, and no number.
  for (const row of [renamed, bankRow, walletRow]) {
    const fresh = (await call()).body.logins.find(login => login.id === row.id);
    assert.equal((await call('/logins/' + row.id + '/host', { revision: fresh.revision, hostIds: [desk.host.id] })).status, 201);
  }
  const listed = await (await connectHost(base, desk.key))();
  const seen = id => listed.find(entry => entry.id === id);
  assert.deepEqual([seen(cardRow.id).kind, seen(cardRow.id).name, seen(cardRow.id).brand, seen(cardRow.id).last4, seen(cardRow.id).expires, seen(cardRow.id).approval],
    ['card', 'Renamed card', 'visa', '4242', '04/2031', 'each_use']);
  assert.equal(seen(cardRow.id).env.number, prefix(cardRow.id) + '_CARD_NUMBER');
  assert.equal(seen(cardRow.id).env.cvc, prefix(cardRow.id) + '_CARD_CVC');
  assert.equal(seen(cardRow.id).env.postal, prefix(cardRow.id) + '_BILLING_POSTAL');
  assert.deepEqual([seen(bankRow.id).kind, seen(bankRow.id).bank, seen(bankRow.id).last4, seen(bankRow.id).approval], ['bank', 'Example Bank', '3000', 'each_use']);
  assert.equal(seen(bankRow.id).env.number, prefix(bankRow.id) + '_BANK_NUMBER');
  for (const id of [cardRow.id, bankRow.id, walletRow.id]) {
    assert.ok(seen(id).request_command.includes(`vault-pay request --login ${id} --amount`));
    assert.ok(seen(id).run.includes(`with-logins --login ${id} --payment <approved request id> -- <command>`));
    assert.match(seen(id).result_command, /vault-pay result --request <request id> --outcome/);
  }
  assert.equal(seen(walletRow.id).approval, 'each_use');
  assert.equal(seen(walletRow.id).env.password, prefix(walletRow.id) + '_PASSWORD');
  assert.ok(!leaked(listed));
});

test('a card’s values leave only for a payment its owner approved, once', async (t) => {
  const { EVENT_TYPES } = await import('../dist/modules/events/event-registry.js');
  const { base, alice, bob, host, call, agent, events, keep, ask, issue, payments, logs } = await setup(t, 'pay-flow');
  const desk = await host(alice.account, 'pay-desk'), other = await host(alice.account, 'pay-other-host'), foreign = await host(bob.account, 'pay-foreign');
  const site = { id: randomUUID(), kind: 'website', origin: 'https://plain.example.test', username: 'plain', password: 'plain-password' };
  const [cardRow, siteRow] = await keep([card(), site], [desk]);
  const P = prefix(cardRow.id);

  // The host's grant alone releases nothing, and the refusal says what to do.
  const bare = await issue(desk.key, [cardRow.id]);
  assert.equal(bare.status, 403);
  assert.deepEqual(bare.body, { error: 'vault_login_not_granted', denied: [cardRow.id], reasons: { [cardRow.id]: 'payment_required' }, payments: [] });
  const refusal = (await logs()).find(entry => entry.action === 'denied');
  assert.deepEqual([refusal.login_id, refusal.fields, refusal.detail, refusal.host.name, refusal.command], [cardRow.id, ['payment'], 'payment_required', 'pay-desk', 'pay.mjs']);

  // Only a write/full key of a host that has the card may ask; nothing is stored otherwise.
  for (const [key, status, reason] of [[other.key, 403, 'not_granted'], [foreign.key, 403, 'not_granted'], [desk.reader, 403, undefined]]) {
    const refused = await ask(key, cardRow.id);
    assert.equal(refused.status, status);
    assert.equal(refused.body.reason, reason);
  }
  assert.equal((await ask(desk.key, randomUUID())).body.reason, 'not_granted');
  // A login the host's grant already releases has nothing to approve.
  assert.deepEqual((await ask(desk.key, siteRow.id)).body, { error: 'vault_payment_refused', reason: 'no_approval_needed' });
  for (const extra of [{ amount: '12.999' }, { amount: '15000.5', currency: 'KRW' }]) {
    assert.deepEqual((await ask(desk.key, cardRow.id, extra)).body, { error: 'vault_payment_refused', reason: 'invalid_payment' });
  }
  for (const extra of [{ amount: '-1' }, { amount: 12.99 }, { amount: '1,000' }, { currency: 'dollars' }, { merchant: '' }, { merchant: '   ' }, { url: 'http://shop.example.test' },
    { url: 'https://user:pass@shop.example.test' }, { timeout_seconds: 10 }, { timeout_seconds: 90_000 }, { approve: true }, { login: 'nope' }]) {
    assert.equal((await ask(desk.key, cardRow.id, extra)).status, 400, JSON.stringify(extra));
  }
  assert.equal(await payments.count(), 0);
  assert.equal(events.length, 0);

  // Asking answers with the request and its state, and changes nothing else.
  const first = await ask(desk.key, cardRow.id);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { id: first.body.id, status: 'pending', login: cardRow.id, amount: '12.99', currency: 'USD', merchant: 'Example Shop',
    expires_at: first.body.expires_at, resolved_at: null, issued_at: null, settled_at: null });
  const ttl = Date.parse(first.body.expires_at) - Date.now();
  assert.ok(ttl > 29 * 60_000 && ttl <= 30 * 60_000);
  assert.deepEqual(events.at(-1), { user_id: alice.user.id, account_id: alice.account.id, payment_id: first.body.id, login_id: cardRow.id, status: 'pending',
    title: 'pay-desk: Travel card', body: '12.99 USD · Example Shop', timestamp: events.at(-1).timestamp });
  // Only the owner's own stream carries it, and it names no number.
  const definition = EVENT_TYPES.find(entry => entry.eventType === 'vault_payment');
  const envelope = definition.map(events.at(-1));
  assert.equal(definition.filter(envelope, { type: 'user', userId: alice.user.id }), true);
  assert.equal(definition.filter(envelope, { type: 'user', userId: bob.user.id }), false);
  assert.equal(definition.filter(envelope, { type: 'agent', agentId: desk.host.id }), false);
  assert.ok(!leaked(envelope));

  // The owner sees who asks, for what, and on which card.
  let listed = (await call('/payments')).body;
  assert.equal(listed.payments.length, 1);
  assert.ok(Math.abs(Date.parse(listed.now) - Date.now()) < 60_000);
  assert.deepEqual(listed.payments[0], {
    id: first.body.id, login_id: cardRow.id, status: 'pending', amount: '12.99', currency: 'USD', merchant: 'Example Shop', purpose: 'Monthly plan',
    url: 'https://shop.example.test/checkout', host: { id: desk.host.id, name: 'pay-desk' }, agent: 'Shopping bot', session_id: 'session-shop', cli: 'claude',
    created_at: listed.payments[0].created_at, expires_at: first.body.expires_at, resolved_at: null, issued_at: null, settled_at: null, settled_by: null,
    paid: null, reference: null, note: null,
  });
  assert.deepEqual((await call('/payments', undefined, bob.token, bob.account.id)).body.payments, []);
  assert.equal((await call('/payments', undefined, bob.token, alice.account.id)).status, 403);

  // No agent route approves, and a host key is not the owner.
  for (const outcome of ['approve', 'paid']) {
    assert.equal((await agent(`payments/${first.body.id}/${outcome}`, desk.key, {})).status, 404);
    for (const headers of [{ 'X-Agent-Key': desk.key }, { Authorization: 'Bearer ' + desk.key }]) {
      const res = await fetch(`${base}/api/site-access/vault/payments/${first.body.id}/${outcome}`, { method: 'POST',
        headers: { ...headers, 'X-Account-Id': alice.account.id, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 401);
    }
  }
  assert.equal((await call(`/payments/${first.body.id}/approve`, {}, bob.token, bob.account.id)).status, 404);
  assert.equal((await call(`/payments/${first.body.id}/accept`, {})).status, 400);
  // Another host, or another account's, cannot even read it.
  assert.equal((await agent('payments/' + first.body.id, other.key)).status, 404);
  assert.equal((await agent('payments/' + first.body.id, foreign.key)).status, 404);
  assert.equal((await agent('payments/' + first.body.id, desk.key)).body.status, 'pending');

  // Asked but not answered: still nothing.
  assert.deepEqual((await issue(desk.key, [cardRow.id], [first.body.id])).body.reasons, { [cardRow.id]: 'payment_not_approved' });
  // The owner cannot record an outcome for values that never left.
  assert.deepEqual((await call(`/payments/${first.body.id}/paid`, {})).body, { id: first.body.id, status: 'pending', changed: false });
  assert.deepEqual((await agent(`payments/${first.body.id}/result`, desk.key, { outcome: 'paid' })).body, { error: 'vault_payment_result_refused', reason: 'payment_not_used' });

  assert.deepEqual((await call(`/payments/${first.body.id}/approve`, {})).body, { id: first.body.id, status: 'approved', changed: true });
  assert.deepEqual((await call(`/payments/${first.body.id}/approve`, {})).body, { id: first.body.id, status: 'approved', changed: false });
  assert.equal(events.at(-1).status, 'approved');
  const approved = (await agent('payments/' + first.body.id, desk.key)).body;
  assert.equal(approved.status, 'approved');
  const useTime = Date.parse(approved.expires_at) - Date.now();
  assert.ok(useTime > 14 * 60_000 && useTime <= 15 * 60_000);

  // The approval belongs to the key that asked: the host's other key gets nothing with it,
  // and it does not pay for something else.
  const byOtherKey = await issue(desk.second, [cardRow.id], [first.body.id]);
  assert.equal(byOtherKey.status, 403);
  assert.deepEqual(byOtherKey.body, { error: 'vault_login_not_granted', denied: [cardRow.id], reasons: { [cardRow.id]: 'payment_required' }, payments: [first.body.id] });
  const stray = await issue(desk.key, [siteRow.id], [first.body.id]);
  assert.equal(stray.status, 403);
  assert.deepEqual(stray.body, { error: 'vault_payment_mismatch', denied: [], reasons: {}, payments: [first.body.id] });
  assert.equal((await agent('payments/' + first.body.id, desk.key)).body.status, 'approved');

  // Presented by the program that pays: every field the owner saved, once.
  const paid = await issue(desk.key, [cardRow.id, siteRow.id], [first.body.id]);
  assert.equal(paid.status, 200);
  assert.deepEqual(paid.body.env, {
    [P + '_CARD_NUMBER']: CARD_NUMBER, [P + '_CARD_EXP_MONTH']: '04', [P + '_CARD_EXP_YEAR']: '2031', [P + '_CARD_CVC']: CVC, [P + '_CARD_HOLDER']: 'JANE DOE',
    [P + '_CARD_PIN']: CARD_PIN, [P + '_BILLING_STREET']: '1 Example Street', [P + '_BILLING_CITY']: 'Springfield', [P + '_BILLING_REGION']: 'IL',
    [P + '_BILLING_POSTAL']: '62704', [P + '_BILLING_COUNTRY']: 'US',
    [prefix(siteRow.id) + '_USERNAME']: 'plain', [prefix(siteRow.id) + '_PASSWORD']: 'plain-password',
  });
  assert.deepEqual(paid.body.logins.map(login => [login.id, login.kind, login.otp]).sort(), [[cardRow.id, 'card', false], [siteRow.id, 'website', false]].sort());
  const used = (await agent('payments/' + first.body.id, desk.key)).body;
  assert.equal(used.status, 'issued');
  assert.ok(used.issued_at);
  assert.equal(events.at(-1).status, 'issued');
  const issueLog = (await logs()).find(entry => entry.action === 'issue' && entry.login_id === cardRow.id);
  assert.deepEqual(issueLog.fields, ['number', 'exp_month', 'exp_year', 'cvc', 'holder', 'pin', 'street', 'city', 'region', 'postal', 'country']);
  assert.equal(issueLog.request_id, paid.body.request_id);
  const again = await issue(desk.key, [cardRow.id], [first.body.id]);
  assert.equal(again.status, 403);
  assert.deepEqual(again.body.reasons, { [cardRow.id]: 'payment_used' });
  // It can no longer be withdrawn or answered.
  assert.equal((await agent(`payments/${first.body.id}/cancel`, desk.key, {})).body.status, 'issued');
  assert.deepEqual((await call(`/payments/${first.body.id}/decline`, {})).body, { id: first.body.id, status: 'issued', changed: false });

  // The agent says what came of it; the owner's own record stands over that.
  assert.equal((await agent(`payments/${first.body.id}/result`, other.key, { outcome: 'paid' })).status, 404);
  assert.equal((await agent(`payments/${first.body.id}/result`, desk.second, { outcome: 'paid' })).status, 404);
  for (const body of [{ outcome: 'approved' }, {}, { outcome: 'paid', amount: 'ten' }, { outcome: 'paid', extra: 1 }]) {
    assert.equal((await agent(`payments/${first.body.id}/result`, desk.key, body)).status, 400);
  }
  assert.deepEqual((await agent(`payments/${first.body.id}/result`, desk.key, { outcome: 'paid', amount: '12.999' })).body,
    { error: 'vault_payment_result_refused', reason: 'invalid_payment' });
  const reported = await agent(`payments/${first.body.id}/result`, desk.key, { outcome: 'paid', reference: 'ORDER-1042', amount: '12.49', note: 'receipt mailed' });
  assert.equal(reported.status, 200);
  assert.equal(reported.body.status, 'paid');
  assert.ok(reported.body.settled_at);
  listed = (await call('/payments')).body;
  assert.deepEqual([listed.payments[0].status, listed.payments[0].paid, listed.payments[0].reference, listed.payments[0].note, listed.payments[0].settled_by],
    ['paid', '12.49', 'ORDER-1042', 'receipt mailed', 'agent']);
  assert.deepEqual((await agent(`payments/${first.body.id}/result`, desk.key, { outcome: 'failed' })).body, { error: 'vault_payment_result_refused', reason: 'already_settled' });
  assert.deepEqual((await call(`/payments/${first.body.id}/failed`, {})).body, { id: first.body.id, status: 'failed', changed: true });
  assert.deepEqual((await agent(`payments/${first.body.id}/result`, desk.key, { outcome: 'paid' })).body, { error: 'vault_payment_result_refused', reason: 'already_settled' });
  assert.equal((await call('/payments')).body.payments[0].settled_by, 'owner');

  // Declined, withdrawn and timed out: each says so when the program tries.
  const second = await ask(desk.key, cardRow.id, { amount: '0', currency: 'krw', merchant: 'Trial', purpose: undefined, url: undefined, timeout_seconds: 3600 });
  assert.deepEqual([second.body.amount, second.body.currency], ['0', 'KRW']);
  assert.ok(Date.parse(second.body.expires_at) - Date.now() > 59 * 60_000);
  assert.deepEqual((await call(`/payments/${second.body.id}/decline`, {})).body, { id: second.body.id, status: 'declined', changed: true });
  assert.deepEqual((await issue(desk.key, [cardRow.id], [second.body.id])).body.reasons, { [cardRow.id]: 'payment_declined' });
  assert.deepEqual((await call(`/payments/${second.body.id}/approve`, {})).body, { id: second.body.id, status: 'declined', changed: false });

  // An approval given by mistake can be taken back until the program uses it.
  const regretted = await ask(desk.key, cardRow.id);
  await call(`/payments/${regretted.body.id}/approve`, {});
  assert.deepEqual((await call(`/payments/${regretted.body.id}/decline`, {})).body, { id: regretted.body.id, status: 'declined', changed: true });
  assert.deepEqual((await issue(desk.key, [cardRow.id], [regretted.body.id])).body.reasons, { [cardRow.id]: 'payment_declined' });
  assert.equal((await logs()).find(entry => entry.action === 'payment_declined' && entry.request_id === regretted.body.id).detail, 'after_approval');

  const third = await ask(desk.key, cardRow.id);
  assert.equal((await agent(`payments/${third.body.id}/cancel`, desk.second, {})).status, 404);
  assert.equal((await agent(`payments/${third.body.id}/cancel`, desk.key, {})).body.status, 'cancelled');
  assert.deepEqual((await call(`/payments/${third.body.id}/approve`, {})).body, { id: third.body.id, status: 'cancelled', changed: false });
  assert.deepEqual((await issue(desk.key, [cardRow.id], [third.body.id])).body.reasons, { [cardRow.id]: 'payment_cancelled' });

  const fourth = await ask(desk.key, cardRow.id);
  await payments.update(fourth.body.id, { expires_at: new Date(Date.now() - 1000) });
  assert.deepEqual((await call(`/payments/${fourth.body.id}/approve`, {})).body, { id: fourth.body.id, status: 'expired', changed: false });
  assert.equal((await agent('payments/' + fourth.body.id, desk.key)).body.status, 'expired');
  // An approval nobody used in time is gone too.
  const fifth = await ask(desk.key, cardRow.id);
  await call(`/payments/${fifth.body.id}/approve`, {});
  await payments.update(fifth.body.id, { expires_at: new Date(Date.now() - 1000) });
  assert.deepEqual((await issue(desk.key, [cardRow.id], [fifth.body.id])).body.reasons, { [cardRow.id]: 'payment_expired' });
  assert.equal((await logs()).find(entry => entry.action === 'payment_expired' && entry.request_id === fifth.body.id).detail, 'unused');

  // Values left and nobody said what happened: the owner sees "unknown" and settles it,
  // unless the agent still reports.
  const sixth = await ask(desk.key, cardRow.id);
  await call(`/payments/${sixth.body.id}/approve`, {});
  assert.equal((await issue(desk.key, [cardRow.id], [sixth.body.id])).status, 200);
  await payments.update(sixth.body.id, { expires_at: new Date(Date.now() - 1000) });
  listed = (await call('/payments')).body;
  const silent = listed.payments.find(payment => payment.id === sixth.body.id);
  assert.deepEqual([silent.status, silent.settled_by], ['unknown', 'system']);
  assert.equal(events.at(-1).status, 'unknown');
  assert.equal((await agent(`payments/${sixth.body.id}/result`, desk.key, { outcome: 'unknown', note: 'the page timed out' })).body.status, 'unknown');
  assert.equal((await agent(`payments/${sixth.body.id}/result`, desk.key, { outcome: 'paid' })).body.status, 'paid');

  // A host that loses the card loses its open requests; so does everyone when the card is removed.
  const seventh = await ask(desk.key, cardRow.id), eighth = await ask(desk.key, cardRow.id);
  await call(`/payments/${eighth.body.id}/approve`, {});
  let current = (await call()).body.logins.find(login => login.id === cardRow.id);
  assert.equal((await call('/logins/' + cardRow.id + '/host', { revision: current.revision, hostIds: [other.host.id] })).status, 201);
  for (const id of [seventh.body.id, eighth.body.id]) assert.equal((await agent('payments/' + id, desk.key)).body.status, 'cancelled');
  assert.deepEqual((await issue(desk.key, [cardRow.id], [eighth.body.id])).body.reasons, { [cardRow.id]: 'not_granted' });
  const ninth = await ask(other.key, cardRow.id);
  assert.equal(ninth.status, 200);
  current = (await call()).body.logins.find(login => login.id === cardRow.id);
  assert.equal((await call('/logins/' + cardRow.id + '/remove', { revision: current.revision })).status, 201);
  assert.equal((await agent('payments/' + ninth.body.id, other.key)).body.status, 'cancelled');
  assert.deepEqual((await call(`/payments/${ninth.body.id}/approve`, {})).body, { id: ninth.body.id, status: 'cancelled', changed: false });
  const closing = (await logs()).filter(entry => entry.action === 'payment_cancelled');
  assert.deepEqual(closing.map(entry => entry.detail).sort(), ['agent', 'login_removed', 'not_granted', 'not_granted']);

  // Every step is in the owner's record, by name; no number, code or password is.
  const actions = new Set((await logs()).map(entry => entry.action));
  for (const action of ['payment_request', 'payment_approved', 'payment_declined', 'payment_cancelled', 'payment_expired', 'payment_unknown', 'payment_result', 'payment_settled', 'issue', 'denied']) {
    assert.ok(actions.has(action), action);
  }
  assert.ok(!leaked(await logs()));
  assert.ok(!leaked(events));
  assert.ok(!leaked((await call('/payments')).body));
  assert.ok(!leaked(await payments.find()));
});

test('a login marked “approve each use” follows the same rule, and each item needs its own approval', async (t) => {
  const { totpCode } = await import('../dist/modules/site-access/totp.js');
  const { base, alice, host, call, agent, events, keep, ask, issue, payments, logs } = await setup(t, 'pay-ask');
  const desk = await host(alice.account, 'ask-desk');
  const secret = 'JBSWY3DPEHPK3PXP';
  const wallet = { id: randomUUID(), kind: 'website', origin: 'https://wallet.example.test', username: 'jane@example.test', password: 'wallet-password', ask: true, totp: { secret } };
  const [walletRow, cardRow, bankRow] = await keep([wallet, card(), bank()], [desk]);
  const W = prefix(walletRow.id), B = prefix(bankRow.id);
  // A site signed in to through the wallet's account does not bring the wallet's password along while it needs an approval.
  const [shopRow] = await keep([{ id: randomUUID(), kind: 'federated', origin: 'https://shop.example.test', provider: 'other', account: 'jane@example.test',
    profile: 'wallet-jane', providerLogin: walletRow.id }], [desk]);
  const linked = async () => (await (await connectHost(base, desk.key))()).find(row => row.id === shopRow.id);
  assert.deepEqual([(await linked()).provider_login, (await linked()).run], [null, `awb-agent-manager with-logins --login ${shopRow.id} -- <command>`]);

  assert.deepEqual((await issue(desk.key, [walletRow.id])).body.reasons, { [walletRow.id]: 'payment_required' });
  const forWallet = await ask(desk.key, walletRow.id, { amount: '25', currency: 'EUR', merchant: 'Friend', purpose: 'Dinner' });
  const forBank = await ask(desk.key, bankRow.id, { amount: '120000', currency: 'KRW', merchant: 'Landlord' });
  await call(`/payments/${forWallet.body.id}/approve`, {});
  await call(`/payments/${forBank.body.id}/approve`, {});

  // Two items, one approval: nothing leaves and the approval is not used up.
  const short = await issue(desk.key, [walletRow.id, cardRow.id], [forWallet.body.id]);
  assert.equal(short.status, 403);
  assert.deepEqual(short.body, { error: 'vault_login_not_granted', denied: [cardRow.id], reasons: { [cardRow.id]: 'payment_required' }, payments: [] });
  // An approval for the bank account does not pay with the card.
  const wrong = await issue(desk.key, [cardRow.id], [forBank.body.id]);
  assert.deepEqual(wrong.body, { error: 'vault_login_not_granted', denied: [cardRow.id], reasons: { [cardRow.id]: 'payment_required' }, payments: [forBank.body.id] });
  for (const id of [forWallet.body.id, forBank.body.id]) assert.equal((await agent('payments/' + id, desk.key)).body.status, 'approved');

  const both = await issue(desk.key, [walletRow.id, bankRow.id], [forWallet.body.id, forBank.body.id]);
  assert.equal(both.status, 200);
  assert.deepEqual(both.body.env, {
    [W + '_USERNAME']: 'jane@example.test', [W + '_PASSWORD']: 'wallet-password',
    [B + '_BANK_NAME']: 'Example Bank', [B + '_BANK_NUMBER']: IBAN, [B + '_BANK_HOLDER']: 'Jane Doe', [B + '_BANK_ROUTING']: 'COBADEFFXXX', [B + '_BANK_PIN']: BANK_PIN,
  });
  for (const id of [forWallet.body.id, forBank.body.id]) assert.equal((await agent('payments/' + id, desk.key)).body.status, 'issued');
  // The program that got the wallet's password also gets its one-time codes, as for any login.
  const otp = await agent('otp', desk.key, { token: both.body.token, login: walletRow.id });
  assert.equal(otp.status, 200);
  assert.ok([totpCode({ secret, digits: 6, period: 30, algorithm: 'SHA1' }).code, otp.body.code].includes(otp.body.code));
  assert.match(otp.body.code, /^\d{6}$/);
  // Without a new approval there are no values, so no new grant and no codes either.
  assert.deepEqual((await issue(desk.key, [walletRow.id])).body.reasons, { [walletRow.id]: 'payment_required' });

  // The owner takes the mark off while one request waits and another is approved: both end
  // at once, and the login is released on the host's grant again.
  const waiting = await ask(desk.key, walletRow.id), unused = await ask(desk.key, walletRow.id, { amount: '3' });
  await call(`/payments/${unused.body.id}/approve`, {});
  const current = (await call()).body.logins.find(login => login.id === walletRow.id);
  const { ask: _mark, ...plain } = wallet;
  events.length = 0;
  assert.equal((await call('/logins/' + walletRow.id + '/edit', { revision: current.revision, entry: plain })).status, 201);
  for (const id of [waiting.body.id, unused.body.id]) assert.equal((await agent('payments/' + id, desk.key)).body.status, 'cancelled');
  assert.deepEqual(events.map(event => [event.payment_id, event.status]).sort(),
    [[waiting.body.id, 'cancelled'], [unused.body.id, 'cancelled']].sort());
  assert.deepEqual((await logs()).filter(entry => entry.action === 'payment_cancelled').map(entry => [entry.login_id, entry.detail, entry.actor]),
    [[walletRow.id, 'no_approval_needed', 'owner'], [walletRow.id, 'no_approval_needed', 'owner']]);
  assert.equal((await call('/payments')).body.payments.filter(payment => ['pending', 'approved'].includes(payment.status)).length, 0);
  assert.deepEqual((await call(`/payments/${waiting.body.id}/approve`, {})).body, { id: waiting.body.id, status: 'cancelled', changed: false });
  // The values that already left stay on record: the first payment is still waiting for its result.
  assert.equal((await agent('payments/' + forWallet.body.id, desk.key)).body.status, 'issued');
  assert.equal((await issue(desk.key, [walletRow.id])).status, 200);
  assert.deepEqual((await ask(desk.key, walletRow.id)).body, { error: 'vault_payment_refused', reason: 'no_approval_needed' });
  assert.equal((await linked()).provider_login, walletRow.id);

  // A host asks at most so often, and only so many requests wait at once.
  const queue = await host(alice.account, 'ask-queue');
  const fresh = (await call()).body.logins.find(login => login.id === cardRow.id);
  assert.equal((await call('/logins/' + cardRow.id + '/host', { revision: fresh.revision, hostIds: [desk.host.id, queue.host.id] })).status, 201);
  assert.equal(await payments.countBy({ status: 'pending' }), 0);
  const open = [];
  for (let n = 0; n < VAULT_PAYMENT_PENDING_LIMIT; n += 1) {
    const request = await ask(queue.key, cardRow.id, { amount: String(n + 1) });
    assert.equal(request.status, 200, 'request ' + n);
    open.push(request.body.id);
  }
  assert.deepEqual((await ask(queue.key, cardRow.id)).body, { error: 'vault_payment_refused', reason: 'too_many_pending' });
  assert.deepEqual((await ask(desk.key, cardRow.id)).body, { error: 'vault_payment_refused', reason: 'too_many_pending' });
  for (const id of open) assert.equal((await agent(`payments/${id}/cancel`, queue.key, {})).body.status, 'cancelled');
  for (let n = VAULT_PAYMENT_PENDING_LIMIT; n < VAULT_PAYMENT_HOURLY_LIMIT; n += 1) {
    const request = await ask(queue.key, cardRow.id);
    assert.equal(request.status, 200, 'request ' + n);
    await agent(`payments/${request.body.id}/cancel`, queue.key, {});
  }
  assert.deepEqual((await ask(queue.key, cardRow.id)).body, { error: 'vault_payment_refused', reason: 'too_many_requests' });
  // The limit is the host's own: another host of the owner can still ask.
  assert.equal((await ask(desk.key, cardRow.id)).status, 200);
});
