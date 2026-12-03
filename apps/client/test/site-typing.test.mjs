import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { sealTypingLogin, typingIntent, typingProblem, usableTypingRequest } from '../src/components/siteTyping.ts';
import { createTypingKey, openSealedLogin, typingSteps } from '../../agent-manager/src/lib/host-mcp/vault-typing.ts';
import { typingIntent as serverIntent } from '../../server/src/modules/site-access/site-access-protocol.ts';

const login = { username: 'synthetic.user', password: 'synthetic-pässword-한글-🔑' };
async function request() {
  const key = await createTypingKey();
  const row = {
    id: randomUUID(), hostId: randomUUID(), hostName: 'Synthetic host', hostKey: key.publicKey, windowTitle: 'Synthetic window',
    note: 'Synthetic note', generation: randomUUID(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
  };
  return { row, key };
}

test('a login sealed in the browser opens only with the requesting host key and request id', async () => {
  const { row, key } = await request();
  const sealed = await sealTypingLogin(row, login, 'username_password');
  assert.match(sealed, /^[\w-]{126,4096}$/);
  for (const secret of [login.username, login.password]) assert.equal(Buffer.from(sealed, 'base64url').includes(secret), false);
  const opened = await openSealedLogin(key.privateKey, row.id, sealed);
  assert.deepEqual(opened, { field: 'username_password', ...login });
  assert.deepEqual(typingSteps(opened), [{ text: login.username }, { key: 'tab' }, { text: login.password }]);
  assert.notEqual(await sealTypingLogin(row, login, 'username_password'), sealed);
  await assert.rejects(openSealedLogin((await createTypingKey()).privateKey, row.id, sealed));
  await assert.rejects(openSealedLogin(key.privateKey, randomUUID(), sealed));
  const tampered = Buffer.from(sealed, 'base64url'); tampered[tampered.length - 1] ^= 1;
  await assert.rejects(openSealedLogin(key.privateKey, row.id, tampered.toString('base64url')));
});

test('only the approved field is sealed and typed', async () => {
  const { row, key } = await request();
  const password = await openSealedLogin(key.privateKey, row.id, await sealTypingLogin(row, login, 'password'));
  assert.deepEqual(password, { field: 'password', password: login.password });
  assert.deepEqual(typingSteps(password), [{ text: login.password }]);
  const username = await openSealedLogin(key.privateKey, row.id, await sealTypingLogin(row, login, 'username'));
  assert.deepEqual(username, { field: 'username', username: login.username });
});

test('logins that would submit a form, lack a username or exceed the relay size are refused before sealing', async () => {
  const { row } = await request();
  assert.equal(typingProblem(login, 'username_password'), null);
  assert.equal(typingProblem({ ...login, username: '' }, 'username_password'), 'username');
  assert.equal(typingProblem({ ...login, username: '' }, 'password'), null);
  assert.equal(typingProblem({ ...login, password: 'line\nbreak' }, 'password'), 'unsupported');
  assert.equal(typingProblem({ ...login, password: 'x'.repeat(2400) }, 'password'), 'unsupported');
  await assert.rejects(sealTypingLogin(row, { ...login, password: 'tab\tinside' }, 'password'));
  assert.ok((await sealTypingLogin(row, { ...login, password: '한'.repeat(760) }, 'password')).length <= 4096);
});

test('the signed intent matches the server and requests from another enrollment or near expiry are ignored', async () => {
  const { row } = await request();
  const scope = { userId: randomUUID(), accountId: randomUUID() };
  const sealed = await sealTypingLogin(row, login, 'password');
  const stored = {
    id: row.id, generation: row.generation, user_id: scope.userId, account_id: scope.accountId, expires_at: new Date(row.expiresAt),
    host_id: row.hostId, host_key: row.hostKey, window_title: row.windowTitle, note: row.note,
  };
  const intent = await typingIntent(row, scope, 'password', sealed);
  assert.equal(intent, serverIntent(stored, 'password', sealed));
  assert.equal(JSON.parse(intent).sealed, createHash('sha256').update(sealed).digest('base64url'));
  assert.equal(usableTypingRequest(row, row.generation), true);
  assert.equal(usableTypingRequest(row, randomUUID()), false);
  assert.equal(usableTypingRequest({ ...row, expiresAt: new Date(Date.now() + 2000).toISOString() }, row.generation), false);
  assert.equal(usableTypingRequest({ ...row, hostKey: 'short' }, row.generation), false);
});
