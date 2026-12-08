// Assistant intake: a retried ticket request returns the ticket it already made
// (docs/app-modes.md "비서 접수 · 재시도"). Runs on SQLite and, with DB_TYPE=postgres,
// on a throwaway Postgres schema (test:qa:pg).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createUser } from './helpers/fixtures.mjs';
import { intakeKeyOf, intakeReplayDecision, isUniqueViolation } from '../dist/modules/tickets/ticket-intake-replay.js';

test('intake keys: only the assistant namespace is replayed', () => {
  assert.equal(intakeKeyOf({ operational_dedupe_key: `intake:${randomUUID()}` })?.startsWith('intake:'), true);
  assert.equal(intakeKeyOf({ operational_dedupe_key: 'outreach:c1:item' }), null, 'other producers keep their behaviour');
  assert.equal(intakeKeyOf({ operational_dedupe_key: 'intake:short' }), null);
  assert.equal(intakeKeyOf({ operational_dedupe_key: 'intake:../../x' }), null);
  assert.equal(intakeKeyOf({}), null);
  assert.equal(isUniqueViolation({ driverError: { code: '23505' } }), true);
  assert.equal(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_UNIQUE' }), true);
  assert.equal(isUniqueViolation({ message: 'UNIQUE constraint failed: tickets.operational_dedupe_key' }), true);
  assert.equal(isUniqueViolation(new Error('timeout')), false);
  assert.equal(intakeReplayDecision({ account_id: 'a', created_by_id: 'u' }, 'a', 'u'), 'replay');
  assert.equal(intakeReplayDecision({ account_id: 'a', created_by_id: 'u' }, 'b', 'u'), 'conflict');
  assert.equal(intakeReplayDecision({ account_id: 'a', created_by_id: 'u' }, 'a', 'v'), 'conflict');
  assert.equal(intakeReplayDecision({ account_id: 'a', created_by_id: '' }, 'a', ''), 'conflict', 'anonymous actors never replay');
});

test('POST /tickets with an intake key: retries return the same ticket, others learn nothing', { timeout: 120000 }, async (t) => {
  const { app, port, modules } = await bootApp();
  t.after(() => closeTestApp(app));
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  const owner = await createUser(app, token, { name: 'Intake owner', role: 'user' });
  const other = await createUser(app, token, { name: 'Other person', role: 'user' });
  const mine = await createAccount(app, token, 'intake-owner', { ownerUserId: owner.id });
  const theirs = await createAccount(app, token, 'intake-other', { ownerUserId: other.id });
  const sessions = new Map([owner, other].map((u) => [u.id, app.get(modules.AuthService).createSession(u.id)]));
  const post = async (body, { user = owner, account = mine.id } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/tickets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessions.get(user.id)}`, 'Content-Type': 'application/json', 'X-Account-Id': account },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const count = (key) => ds.getRepository('Ticket').count({ where: { operational_dedupe_key: key } });

  const key = `intake:${randomUUID()}`;
  const body = { title: 'Login button crashes on Android', description: 'From the assistant', operational_dedupe_key: key };
  const first = await post(body);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.account_id, mine.id);
  assert.equal(first.body.replayed, undefined);

  const retry = await post(body);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.id, first.body.id, 'the retry returns the ticket the first request made');
  assert.equal(retry.body.replayed, true);
  assert.equal(await count(key), 1, 'no second ticket');

  const changed = await post({ ...body, title: 'A different title on retry' });
  assert.equal(changed.body.id, first.body.id, 'the key, not the text, identifies the request');
  assert.equal(await count(key), 1);

  const stranger = await post(body, { user: other, account: theirs.id });
  assert.equal(stranger.status, 409);
  assert.deepEqual(Object.keys(stranger.body).sort(), ['code', 'error']);
  assert.equal(stranger.body.code, 'intake_key_used');
  assert.ok(!JSON.stringify(stranger.body).includes(first.body.id), 'nothing about the existing ticket leaks');
  assert.equal((await ds.getRepository('Ticket').count({ where: { account_id: theirs.id } })), 0);

  const concurrentKey = `intake:${randomUUID()}`;
  const both = await Promise.all([1, 2].map(() => post({ title: 'Concurrent intake', operational_dedupe_key: concurrentKey })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 201], JSON.stringify(both.map((r) => r.body)));
  assert.equal(both[0].body.id, both[1].body.id);
  assert.equal(await count(concurrentKey), 1);

  const plain = await post({ title: 'No key', description: '' });
  assert.equal(plain.status, 201, 'requests without a key are unchanged');
});
