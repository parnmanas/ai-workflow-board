import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Account } from '../dist/entities/Account.js';
import { RuntimeHost } from '../dist/entities/RuntimeHost.js';
import { User } from '../dist/entities/User.js';
import { sessionStore } from '../dist/modules/mcp/internal/session-store.js';
import { sendWebResponse } from '../dist/modules/mcp/internal/express-bridge.js';
import { installToolAuthzGate } from '../dist/modules/mcp/shared/tool-authz-gate.js';
import { mcpRequestPreview } from '../dist/modules/mcp/shared/request-preview.js';
import { registerVoicePhoneTools } from '../dist/modules/mcp/tools/voice-phone-tools.js';

test('Dot and Host phone tools use the current owner permission and account, including after revocation', async t => {
  const db = new DataSource({ type: 'sqljs', entities: [User, Account, RuntimeHost], synchronize: true });
  await db.initialize();
  t.after(() => db.destroy());
  const user = await db.getRepository(User).save({ name: 'phone owner', role: 'user', permissions: '["voice.call"]' });
  const account = await db.getRepository(Account).save({ name: 'phone account', owner_user_id: user.id });
  const host = await db.getRepository(RuntimeHost).save({ name: 'phone host', hostname: 'test', account_id: account.id });
  const dispatched = [];
  const history = [];
  const voicePhoneService = {
    async create(a, u, input) { dispatched.push({ a, u, input }); return { id: input.request_id }; },
    async options() { return { providers: { gemini: true } }; },
    async list(a, u) { history.push([a, u]); return { calls: [] }; },
  };
  const input = { provider: 'gemini', request_id: randomUUID(), destination: '+82212345678', objective: 'private booking details' };
  const appId = randomUUID(), hostId = randomUUID();
  const userAuth = { source: 'oauth', scope: 'full', accountId: account.id, userId: user.id };
  const hostAuth = { source: 'db', scope: 'full', accountId: account.id, agentId: host.id };
  function register(id, auth) {
    sessionStore.register(id, { close: async () => {} }, {}, auth);
    t.after(() => sessionStore.remove(id));
  }
  function tools(profile) {
    const handlers = new Map();
    const server = { tool(name, ...args) { handlers.set(name, args.at(-1)); return {}; } };
    installToolAuthzGate(server, db, 'voice-phone', profile);
    registerVoicePhoneTools(server, { dataSource: db, voicePhoneService });
    return handlers;
  }
  register(appId, userAuth);
  register(hostId, hostAuth);
  const appTools = tools('account-app');
  const appCall = appTools.get('start_voice_phone_call');
  const list = appTools.get('list_voice_phone_calls');
  assert.ok(!(await list({}, { sessionId: appId })).isError);
  assert.deepEqual(history, []);
  assert.ok(!(await list({ include_history: true }, { sessionId: appId })).isError);
  assert.deepEqual(history, [[account.id, user.id]]);
  const hostCall = tools('full').get('start_voice_phone_call');
  assert.ok(!(await appCall(input, { sessionId: appId })).isError);
  assert.ok(!(await hostCall(input, { sessionId: hostId })).isError);
  assert.deepEqual(dispatched.map(({ a, u }) => [a, u]), [[account.id, user.id], [account.id, user.id]]);

  const readApp = randomUUID();
  register(readApp, { ...userAuth, scope: 'read' });
  assert.ok((await appCall(input, { sessionId: readApp })).isError);
  const foreignHost = randomUUID();
  register(foreignHost, { ...hostAuth, accountId: randomUUID() });
  assert.ok((await hostCall(input, { sessionId: foreignHost })).isError);
  await db.getRepository(User).update(user.id, { permissions: '["voice.use"]' });
  assert.ok((await hostCall(input, { sessionId: hostId })).isError);
  assert.ok((await appCall(input, { sessionId: appId })).isError);
  assert.equal(dispatched.length, 2);
  const log = mcpRequestPreview({ method: 'tools/call', params: { name: 'start_voice_phone_call', arguments: input } });
  assert.ok(!log.includes(input.destination) && !log.includes(input.objective));
});

test('MCP returns phone details to the caller without copying response content into diagnostics', async () => {
  const privateResult = { destination: '+82212345678', summary: 'Private booking details' };
  const response = Response.json({ jsonrpc: '2.0', id: 1, result: privateResult });
  const headers = new Map();
  const logs = [];
  let delivered;
  await sendWebResponse(response, {
    status() {}, setHeader(name, value) { headers.set(name, value); },
    getHeader(name) { return headers.get(name); }, end(buffer) { delivered = JSON.parse(buffer.toString()); },
  }, { log: (...args) => logs.push(args) });
  assert.deepEqual(delivered.result, privateResult);
  assert.equal(logs.length, 1);
  assert.match(logs[0][0], /status=200/);
  assert.equal(logs[0].length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /Private booking details|82212345678/);
});
