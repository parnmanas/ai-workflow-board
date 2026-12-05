import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createProject, createTicket, createUser } from './helpers/fixtures.mjs';

const issuer = 'https://awb.example.org';
const resource = issuer + '/mcp';
const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
const scope = 'awb.read offline_access';

test('Google connector discovery, account consent, scoped MCP tools, refresh and disconnect', async t => {
  process.env.AWB_PUBLIC_URL = issuer;
  process.env.MCP_DEV_MODE = 'false';
  const { app, port, modules: { getDataSourceToken } } = await bootApp();
  t.after(() => closeTestApp(app));
  const base = 'http://127.0.0.1:' + port;
  const { GoogleOAuthService } = await import('../dist/services/google-oauth.service.js');
  const { AuthService } = await import('../dist/services/auth.service.js');
  const google = app.get(GoogleOAuthService);
  const alice = await createUser(app, getDataSourceToken, { name: 'alice', role: 'user' });
  const bob = await createUser(app, getDataSourceToken, { name: 'bob', role: 'user' });
  const owned = await createAccount(app, getDataSourceToken, 'owned', { ownerUserId: alice.id });
  const other = await createAccount(app, getDataSourceToken, 'other', { ownerUserId: bob.id });
  const project = await createProject(app, getDataSourceToken, owned.id);
  const privateTicket = await createTicket(app, getDataSourceToken, { accountId: other.id, title: 'Private ticket' });
  const ticket = await createTicket(app, getDataSourceToken, { accountId: owned.id, title: 'Shared ticket' });
  t.mock.method(google, 'getAuthUrl', async (uri, state) => {
    assert.equal(uri, issuer + '/api/auth/oauth/google/callback');
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ state });
  });
  t.mock.method(google, 'exchangeCodeForUser', async (code, uri) => {
    assert.equal(uri, issuer + '/api/auth/oauth/google/callback');
    return { sub: 'google-alice', email: alice.email, name: alice.name, email_verified: code === 'verified', picture: '' };
  });

  const challenge = await fetch(base + '/mcp');
  assert.equal(challenge.status, 401);
  const discoveryChallenge = challenge.headers.get('www-authenticate');
  assert.ok(discoveryChallenge.includes(issuer + '/.well-known/oauth-protected-resource/mcp'));
  assert.match(discoveryChallenge, /\bscope="awb\.read awb\.manage awb\.keys offline_access"/);
  assert.doesNotMatch(discoveryChallenge, /\berror=/);
  function assertInvalidBearer(response) {
    assert.equal(response.status, 401);
    const header = response.headers.get('www-authenticate');
    assert.ok(header.includes(`resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`));
    assert.match(header, /\berror="invalid_token"/);
    assert.doesNotMatch(header, /\bscope=/);
  }
  const metadata = await (await fetch(base + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  assert.ok(metadata.scopes_supported.includes('awb.manage'));
  const server = await (await fetch(base + '/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  process.env.AWB_PUBLIC_URL = issuer + '/awb';
  assert.equal((await (await fetch(base + '/.well-known/oauth-authorization-server/awb')).json()).issuer, issuer + '/awb');
  assert.equal((await (await fetch(base + '/.well-known/oauth-protected-resource/awb/mcp')).json()).resource, issuer + '/awb/mcp');
  process.env.AWB_PUBLIC_URL = issuer;
  const register = (uri, method) => fetch(base + new URL(server.registration_endpoint).pathname, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: method }),
  });
  assert.equal((await register('https://example.org/callback', 'none')).status, 400);
  process.env.MCP_OAUTH_REDIRECT_URIS = 'https://assistant.example.net/auth/callback';
  const otherClient = await register('https://assistant.example.net/auth/callback', 'none');
  assert.equal(otherClient.status, 201);
  assert.equal((await otherClient.json()).client_name, 'https://assistant.example.net');
  const registration = await register(redirectUri, 'none');
  assert.equal(registration.status, 201);
  const client = await registration.json();
  const claudeUri = 'https://claude.ai/api/mcp/auth_callback';
  const claudeRegistration = await register(claudeUri, 'client_secret_post');
  assert.equal(claudeRegistration.status, 201);
  const claude = await claudeRegistration.json();
  assert.equal(claude.client_name, 'Claude');
  assert.ok(claude.client_secret);

  // Follow the real browser redirect chain with only Google's code exchange substituted.
  async function begin(connector = client, uri = redirectUri, requested = scope) {
    const verifier = randomBytes(40).toString('base64url');
    const params = new URLSearchParams({ client_id: connector.client_id, redirect_uri: uri, response_type: 'code', resource,
      state: 'return-to-chat', scope: requested, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    const authorize = await fetch(base + new URL(server.authorization_endpoint).pathname + '?' + params, { redirect: 'manual' });
    const next = new URL(authorize.headers.get('location'));
    assert.equal(next.origin, issuer);
    assert.equal(next.pathname, '/api/auth/oauth/google/start');
    const cookie = authorize.headers.get('set-cookie').split(';')[0];
    assert.ok(authorize.headers.get('set-cookie').includes('HttpOnly'));
    const signIn = await fetch(base + next.pathname + next.search, { headers: { cookie }, redirect: 'manual' });
    const googleUrl = new URL(signIn.headers.get('location'));
    assert.equal(googleUrl.origin, 'https://accounts.google.com');
    const callback = async (code) => {
      const params = new URLSearchParams({ state: googleUrl.searchParams.get('state'), code });
      const res = await fetch(base + '/api/auth/oauth/google/callback?' + params, { headers: { cookie }, redirect: 'manual' });
      return new URL(res.headers.get('location'));
    };
    return { callback, verifier, cookie, requested };
  }
  const invalidIdentity = await begin();
  assert.equal((await invalidIdentity.callback('unverified')).searchParams.get('error'), 'access_denied');

  async function decision(flow, value, accountId, keys = false, offline = flow.requested.includes('offline_access')) {
    const consent = await flow.callback('verified');
    assert.equal(consent.origin, issuer);
    const page = base + consent.pathname;
    assert.equal((await fetch(page)).status, 400);
    const body = await (await fetch(page, { headers: { cookie: flow.cookie, 'accept-language': 'en' } })).text();
    assert.equal(body.includes('Allow account actions'), flow.requested.includes('awb.manage'));
    assert.ok(body.includes('name="offline"'), 'the owner can allow renewal whatever the app requested');
    assert.ok(body.includes(alice.email) && body.includes(owned.id));
    assert.ok(!body.includes(other.id));
    const post = (id, origin) => fetch(page, { method: 'POST', redirect: 'manual',
      headers: { cookie: flow.cookie, origin }, body: new URLSearchParams({ account_id: id, decision: value, ...(keys && { keys: 'allow' }), ...(offline && { offline: 'allow' }) }) });
    assert.equal((await post(accountId, 'https://example.org')).status, 403);
    if (value === 'allow') assert.equal((await post(other.id, issuer)).status, 403);
    const res = await post(accountId, issuer);
    assert.equal(res.status, 303);
    const dest = new URL(res.headers.get('location'));
    assert.equal(dest.searchParams.get('iss'), issuer);
    assert.equal(dest.searchParams.get('state'), 'return-to-chat');
    return dest;
  }
  const denied = await decision(await begin(), 'deny', owned.id);
  assert.equal(denied.searchParams.get('error'), 'access_denied');
  const token = params => fetch(base + new URL(server.token_endpoint).pathname, {
    method: 'POST', body: new URLSearchParams({ client_id: client.client_id, resource, ...params }),
  });
  async function grant(connector = client, uri = redirectUri, requested = scope, choice = 'allow', keys = false, offline = requested.includes('offline_access')) {
    const flow = await begin(connector, uri, requested);
    const returned = await decision(flow, choice, owned.id, keys, offline);
    assert.equal(returned.origin + returned.pathname, uri);
    const params = { grant_type: 'authorization_code', code: returned.searchParams.get('code'), redirect_uri: uri,
      client_id: connector.client_id, code_verifier: flow.verifier, ...(connector.client_secret && { client_secret: connector.client_secret }) };
    assert.equal((await token({ ...params, code_verifier: randomBytes(40).toString('base64url') })).status, 400);
    assert.equal((await token({ ...params, resource: issuer + '/other' })).status, 400);
    const res = await token(params);
    assert.equal(res.status, 200);
    assert.equal((await token(params)).status, 400);
    return res.json();
  }
  const access = await grant();
  assert.equal(access.scope, scope);
  const claudeAccess = await grant(claude, claudeUri, 'awb.read');
  assert.equal(typeof claudeAccess.refresh_token, 'undefined');
  const mcp = new Client({ name: 'external-client', version: '1.0' });
  const endpoint = new URL('/mcp', base);
  let bearer = access.access_token;
  const transport = new StreamableHTTPClientTransport(endpoint, { fetch: (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', 'Bearer ' + bearer);
    return fetch(url, { ...init, headers });
  } });
  await mcp.connect(transport);
  t.after(() => mcp.close());
  const { tools } = await mcp.listTools();
  assert.ok(tools.every(tool => tool._meta?.securitySchemes?.length));
  const reads = tools.filter(tool => tool._meta.securitySchemes.some(scheme => scheme.scopes.includes('awb.read')));
  assert.deepEqual(reads.map(tool => tool.name).sort(), ['get_project', 'get_ticket', 'list_projects', 'list_tickets']);
  assert.ok(reads.every(tool => tool.annotations?.readOnlyHint === true));
  const sessionTool = tools.find(tool => tool.name === 'send_session_message');
  assert.deepEqual(sessionTool._meta.securitySchemes, [{ type: 'oauth2', scopes: ['awb.manage', 'offline_access'] }]);
  const deniedSend = await mcp.callTool({ name: 'send_session_message', arguments: { session_id: 'example', content: 'Hello' } });
  assert.equal(deniedSend.isError, true);
  const upgrade = deniedSend._meta['mcp/www_authenticate'][0];
  assert.ok(upgrade.includes(`resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`));
  assert.ok(upgrade.includes('error="insufficient_scope"') && upgrade.includes('scope="awb.manage offline_access"') && upgrade.includes('error_description='));
  const deniedCreate = await mcp.callTool({ name: 'create_ticket', arguments: { title: 'Blocked before consent' } });
  assert.equal(deniedCreate.isError, true);
  assert.equal(await app.get(getDataSourceToken()).getRepository('Ticket').countBy({ title: 'Blocked before consent' }), 0);
  assert.ok((await mcp.callTool({ name: 'list_projects', arguments: {} })).content[0].text.includes(project.name));
  assert.ok((await mcp.callTool({ name: 'get_ticket', arguments: { ticket_id: ticket.id } })).content[0].text.includes(ticket.title));
  assert.equal((await mcp.callTool({ name: 'get_ticket', arguments: { ticket_id: privateTicket.id } })).isError, true);
  const sessionRequest = (credential, sessionId = transport.sessionId) => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json',
    accept: 'application/json, text/event-stream', authorization: 'Bearer ' + credential, 'mcp-session-id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal((await sessionRequest(claudeAccess.access_token)).status, 404);
  const refresh = (refresh_token) => token({ grant_type: 'refresh_token', refresh_token });
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: access.refresh_token, scope: 'awb.read awb.manage offline_access' })).status, 400);
  const rotation = await refresh(access.refresh_token);
  assert.equal(rotation.status, 200);
  const rotated = await rotation.json();
  assert.ok(rotated.refresh_token !== access.refresh_token, 'rotation must issue a different refresh token');
  assert.equal((await sessionRequest(bearer)).status, 401);
  bearer = rotated.access_token;
  assert.deepEqual((await mcp.listTools()).tools, tools);
  assert.equal((await refresh(access.refresh_token)).status, 400);
  assert.equal((await sessionRequest(bearer)).status, 401);
  const simultaneous = await grant();
  const attempts = await Promise.all([refresh(simultaneous.refresh_token), refresh(simultaneous.refresh_token)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 400]);
  const winner = await attempts.find(r => r.ok).json();
  assert.equal((await sessionRequest(winner.access_token)).status, 401);

  const management = (user, account) => ({ authorization: 'Bearer ' + app.get(AuthService).createSession(user.id), 'x-account-id': account.id });
  const list = base + '/api/mcp-oauth/connections';
  const owner = management(alice, owned);
  const stranger = management(bob, other);
  const { connections } = await (await fetch(list, { headers: owner })).json();
  assert.deepEqual(connections.map(c => c.client_name), ['Claude']);
  assert.deepEqual((await (await fetch(list, { headers: stranger })).json()).connections, []);
  await fetch(list + '/' + connections[0].id, { method: 'DELETE', headers: stranger });
  assert.equal((await (await fetch(list, { headers: owner })).json()).connections.length, 1);
  assert.equal((await fetch(list + '/' + connections[0].id, { method: 'DELETE', headers: owner })).status, 200);
  assertInvalidBearer(await sessionRequest(claudeAccess.access_token));

  const readChoice = await grant(client, redirectUri, 'awb.read awb.manage', 'read');
  assert.equal(readChoice.scope, 'awb.read');
  const manage = await grant(client, redirectUri, 'awb.read awb.manage awb.keys offline_access', 'allow', true);
  assert.equal(manage.scope, 'awb.read awb.manage offline_access', 'a user without key administration cannot grant it');
  const appClient = new Client({ name: 'AWB app', version: '1' });
  const managedTransport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: {
    authorization: 'Bearer ' + manage.access_token, 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': 'native-sender',
  } } });
  await appClient.connect(managedTransport);
  t.after(() => appClient.close());
  const fullTools = (await appClient.listTools()).tools;
  assert.deepEqual(fullTools, tools, 'a scan using a read grant discovers the same actions as a scan after consent');
  const names = fullTools.map(t => t.name);
  for (const name of ['create_ticket', 'move_ticket', 'add_comment', 'list_sessions', 'open_session', 'send_session_message', 'get_session_messages', 'get_business_cashbook', 'get_action']) {
    assert.ok(names.includes(name), name);
  }
  for (const name of ['list_session_hosts', 'list_sessions', 'get_session_messages']) {
    assert.equal(fullTools.find(tool => tool.name === name)?.annotations?.readOnlyHint, true, name);
  }
  assert.ok(!fullTools.find(tool => tool.name === 'send_session_message').annotations?.readOnlyHint);
  const call = (name, args = {}) => appClient.callTool({ name, arguments: args });
  const me = JSON.parse((await call('whoami')).content[0].text);
  assert.equal(me.user_id, alice.id);
  assert.equal(me.account_id, owned.id);
  assert.equal((await call('list_session_hosts')).isError, true, 'ordinary users need agent_sessions.use even with app consent');
  const ds = app.get(getDataSourceToken());
  await ds.getRepository('User').update(alice.id, { permissions: JSON.stringify(['agent_sessions.use']) });
  assert.ok(!(await call('list_session_hosts')).isError);
  assert.equal((await call('get_ticket', { ticket_id: privateTicket.id })).isError, true);
  assert.equal((await call('create_ticket', { account_id: other.id, title: 'wrong account' })).isError, true);
  const added = await call('create_ticket', { title: 'From connected app' });
  assert.ok(!added.isError, added.content[0].text);
  const commented = await call('add_comment', { ticket_id: ticket.id, content: 'App note', author_id: bob.id, author_type: 'agent' });
  assert.ok(!commented.isError, commented.content[0].text);
  const saved = await ds.getRepository('Comment').findOneByOrFail({ ticket_id: ticket.id, content: 'App note' });
  assert.equal(saved.author_type, 'user');
  assert.equal(saved.author_id, alice.id);
  const rooms = ds.getRepository('ChatRoom');
  const mine = await rooms.save(rooms.create({ account_id: owned.id, type: 'group', name: 'Own room' }));
  const theirs = await rooms.save(rooms.create({ account_id: other.id, type: 'group', name: 'Outside room' }));
  for (const room of [mine, theirs]) {
    await ds.getRepository('ChatRoomParticipant').insert({ room_id: room.id, participant_id: alice.id, participant_type: 'user' });
  }
  const roomList = (await call('list_chat_rooms')).content[0].text;
  assert.ok(roomList.includes(mine.id) && !roomList.includes(theirs.id), roomList);
  const chat = await call('send_chat_room_message', { room_id: mine.id, content: 'Room note' });
  assert.ok(!chat.isError, chat.content[0].text);
  assert.ok((await call('get_chat_room_messages', { room_id: mine.id })).content[0].text.includes('Room note'));
  assert.equal((await call('send_chat_room_message', { room_id: theirs.id, content: 'wrong account' })).isError, true);
  await ds.getRepository('User').update(alice.id, { permissions: '[]' });
  assert.equal((await call('list_session_hosts')).isError, true, 'permission removal takes effect on an open connection');
  const actions = ds.getRepository('Action');
  const action = await actions.save(actions.create({ account_id: owned.id, name: 'My action' }));
  const foreignAction = await actions.save(actions.create({ account_id: other.id, name: 'Other action' }));
  assert.equal((await call('get_action', { id: action.id })).isError, true);
  await ds.getRepository('User').update(alice.id, { permissions: JSON.stringify(['admin.actions']) });
  assert.ok(!(await call('get_action', { id: action.id })).isError);
  assert.equal((await call('get_action', { id: foreignAction.id })).isError, true);
  assert.equal((await call('list_actions', { account_id: '' })).isError, true);
  const visibleTickets = (await call('list_tickets')).content[0].text;
  assert.ok(visibleTickets.includes(ticket.id));
  assert.ok(!visibleTickets.includes(privateTicket.id));
  await ds.getRepository('User').update(alice.id, { permissions: JSON.stringify(['admin.api_keys']) });
  assert.deepEqual(tools.find(tool => tool.name === 'create_api_key')._meta.securitySchemes[0].scopes, ['awb.manage', 'awb.keys', 'offline_access']);
  const deniedKey = await call('create_api_key', { name: 'not-issued' });
  assert.equal(deniedKey.isError, true);
  assert.match(deniedKey._meta['mcp/www_authenticate'][0], /scope="awb.manage awb.keys offline_access"/);
  const narrowed = await token({ grant_type: 'refresh_token', refresh_token: manage.refresh_token, scope: 'awb.read offline_access' });
  assert.equal(narrowed.status, 200);
  const reduced = await narrowed.json();
  assert.equal(reduced.scope, 'awb.read offline_access');
  const reused = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    authorization: 'Bearer ' + reduced.access_token, 'mcp-session-id': managedTransport.sessionId }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  assert.equal(reused.status, 404, 'a narrowed grant cannot reuse its full tool session');
  assert.equal((await grant(client, redirectUri, 'awb.manage awb.keys')).scope, 'awb.manage', 'key issuance requires separate opt-in');
  const keyGrant = await grant(client, redirectUri, 'awb.manage awb.keys', 'allow', true);
  assert.equal(keyGrant.scope, 'awb.manage awb.keys');
  const keyClient = new Client({ name: 'key admin', version: '1' });
  await keyClient.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: 'Bearer ' + keyGrant.access_token } } }));
  t.after(() => keyClient.close());
  const issued = await keyClient.callTool({ name: 'create_api_key', arguments: { name: 'account-test', scope: 'read' } });
  assert.ok(!issued.isError && JSON.parse(issued.content[0].text).raw_key);

  const { McpOAuthService } = await import('../dist/modules/mcp-oauth/mcp-oauth.service.js');
  const oauth = app.get(McpOAuthService);
  const grants = ds.getRepository('McpOAuthGrant');
  if (ds.options.type === 'sqljs') await t.test('a revocation retry persists an earlier failed SQLite write', async st => {
    const current = await grant();
    const { extra: { grantId } } = await oauth.verifyAccessToken(current.access_token);
    const { default: db } = await import('../dist/db.js');
    const original = db.flushSqljs;
    let attempts = 0;
    st.mock.method(db, 'flushSqljs', async (...args) => {
      if (++attempts === 1) throw new Error('Simulated unavailable disk');
      return original(...args);
    });
    await assert.rejects(oauth.disconnect(grantId, alice.id, owned.id), { name: 'TemporarilyUnavailableError' });
    await oauth.revokeToken(client, { token: current.refresh_token });
    await oauth.disconnect(grantId, alice.id, owned.id);
    assert.equal(attempts, 2);
    await assert.rejects(oauth.verifyAccessToken(current.access_token));
  });
  const hour = 3_600_000;
  const day = 24 * hour;
  // Keep synthetic clocks monotonic across subtests so SDK rate-limit windows
  // and the real database-backed authorization checks see the same timeline.
  const initialTime = Date.now() + day;
  function calendar(st, start) {
    // Preserve the native Date constructor TypeORM's SQLite mapper uses to
    // recognize Date columns. Only the OAuth protocol clock needs to advance.
    let now = start;
    st.mock.method(Date, 'now', () => now);
    return time => { now = time; };
  }
  async function deadline(grantId) {
    const row = await grants.findOneOrFail({ where: { id: grantId }, select: ['expires_at'] });
    return row.expires_at.getTime();
  }
  async function renew(current, params = {}) {
    const response = await token({ grant_type: 'refresh_token', refresh_token: current.refresh_token, ...params });
    assert.equal(response.status, 200);
    const next = await response.json();
    assert.ok(current.access_token !== next.access_token, 'access credential must rotate');
    assert.ok(current.refresh_token !== next.refresh_token, 'refresh credential must rotate or be removed');
    return next;
  }
  await t.test('renewable approval survives repeated old absolute deadlines; late replay revokes the family', async st => {
    const setTime = calendar(st, initialTime);
    const initial = await grant();
    const { extra: { grantId } } = await oauth.verifyAccessToken(initial.access_token);
    assert.equal(await deadline(grantId), initialTime + 30 * day);
    setTime(initialTime + hour);
    await assert.rejects(oauth.verifyAccessToken(initial.access_token));
    let current = initial;
    for (const offset of [30 * day - 1, 30 * day, 59 * day, 88 * day]) {
      setTime(initialTime + offset);
      current = await renew(current);
      assert.equal(current.expires_in, hour / 1000);
      assert.equal(current.scope, scope);
      assert.equal(await deadline(grantId), Date.now() + 30 * day);
      const verified = await oauth.verifyAccessToken(current.access_token);
      assert.equal(verified.extra.accountId, owned.id);
      assert.equal(verified.clientId === client.client_id, true);
    }
    assert.equal((await refresh(initial.refresh_token)).status, 400);
    await assert.rejects(oauth.verifyAccessToken(current.access_token));
    assert.equal((await refresh(current.refresh_token)).status, 400);
  });

  await t.test('idle cutoff is exclusive; foreign client, wrong audience and scope escalation cannot prolong it', async st => {
    const start = initialTime + 90 * day;
    const setTime = calendar(st, start);
    const untouched = await grant();
    const expired = await grant();
    const { extra: { grantId } } = await oauth.verifyAccessToken(untouched.access_token);
    setTime(start + 30 * day - 1);
    for (const params of [
      { client_id: claude.client_id, client_secret: claude.client_secret }, { resource: issuer + '/other' },
      { scope: 'awb.read awb.manage offline_access' },
    ]) {
      const response = await token({ grant_type: 'refresh_token', refresh_token: untouched.refresh_token, ...params });
      assert.equal(response.status, 400);
    }
    assert.equal(await deadline(grantId), start + 30 * day);
    setTime(start + 30 * day);
    assert.equal((await refresh(untouched.refresh_token)).status, 400);
    setTime(start + 30 * day + 1);
    assert.equal((await refresh(expired.refresh_token)).status, 400);
  });

  await t.test('pre-upgrade approval retains its original 30-day promise and a fresh approval is renewable', async st => {
    const start = initialTime + 130 * day;
    const setTime = calendar(st, start);
    const { keyedDigest } = await import('../dist/services/encryption.service.js');
    const id = randomUUID();
    // Reproduce the old stored columns and refresh wire format. Omit the
    // renewal-policy column so the migrated DB default decides this family's policy.
    await grants.insert({ id, user_id: alice.id, account_id: owned.id, client_id: client.client_id,
      client_name: 'ChatGPT', resource, scope: 'awb.read', refresh_version: 2,
      access_hash: createHash('sha256').update(randomBytes(32)).digest('hex'),
      access_expires_at: new Date(start + hour), expires_at: new Date(start + 30 * day) });
    const signature = keyedDigest('mcp-oauth-refresh', JSON.stringify([id, client.client_id, resource, 2]));
    const legacy = { refresh_token: `awbr_${id}.2.${signature}` };
    setTime(start + 30 * day - 60_000);
    const last = await renew(legacy, { scope: 'awb.read' });
    assert.equal(last.expires_in, 60);
    assert.equal(typeof last.refresh_token, 'string');
    assert.equal(await deadline(id), start + 30 * day);
    setTime(start + 30 * day);
    await assert.rejects(oauth.verifyAccessToken(last.access_token));
    assert.equal((await refresh(last.refresh_token)).status, 400);
    const newConsent = await grant();
    setTime(Date.now() + 29 * day);
    assert.equal((await renew(newConsent)).expires_in, hour / 1000);
  });

  await t.test('an owner can decline renewal even when the app asks for it', async st => {
    const start = initialTime + 200 * day;
    calendar(st, start);
    for (const requested of [scope, 'awb.read']) {
      const online = await grant(client, redirectUri, requested, 'read', false, false);
      assert.equal(online.scope, 'awb.read');
      assert.equal(typeof online.refresh_token, 'undefined');
      assert.equal(online.expires_in, hour / 1000);
    }
    const onlineClient = new Client({ name: 'test-online-client', version: '1' });
    await onlineClient.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: 'Bearer ' + (await grant(client, redirectUri, 'awb.read')).access_token } },
    }));
    try {
      const denied = await onlineClient.callTool({ name: 'send_session_message', arguments: { session_id: 'example', content: 'test' } });
      assert.match(denied._meta['mcp/www_authenticate'][0], /scope="awb\.manage offline_access"/);
    } finally { await onlineClient.close(); }
  });

  await t.test('explicit account scopes on refresh preserve approved renewal beyond day 30', async st => {
    const start = initialTime + 201 * day;
    const setTime = calendar(st, start);
    const accountScopes = 'awb.read awb.manage awb.keys';
    let current = await grant(client, redirectUri, accountScopes, 'allow', true, true);
    const { extra: { grantId } } = await oauth.verifyAccessToken(current.access_token);
    for (const offset of [hour, 29 * day, 31 * day]) {
      setTime(start + offset);
      assertInvalidBearer(await sessionRequest(current.access_token));
      current = await renew(current, { scope: accountScopes });
      assert.equal(current.scope, accountScopes + ' offline_access');
      assert.equal(typeof current.refresh_token, 'string');
      assert.equal(await deadline(grantId), Date.now() + 30 * day);
    }
    current = await renew(current, { scope: 'awb.read' });
    assert.equal(current.scope, 'awb.read offline_access');
    const broaden = await token({ grant_type: 'refresh_token', refresh_token: current.refresh_token, scope: accountScopes });
    assert.equal((await broaden.json()).error, 'invalid_scope');
    const reader = new Client({ name: 'scoped-refresh-test', version: '1' });
    await reader.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: 'Bearer ' + current.access_token } },
    }));
    try {
      const result = await reader.callTool({ name: 'list_projects', arguments: {} });
      assert.ok(!result.isError && result.content[0].text.includes(project.name));
      const denied = await reader.callTool({ name: 'create_ticket', arguments: { title: 'Outside narrowed scope' } });
      assert.equal(denied.isError, true);
    } finally { await reader.close(); }
  });

  await t.test('renewal still enforces current permissions, explicit disconnect and account ownership', async st => {
    const start = initialTime + 240 * day;
    const setTime = calendar(st, start);
    const allowed = await grant(client, redirectUri, 'awb.manage awb.keys offline_access', 'allow', true);
    const accountGrant = await grant();
    setTime(start + 29 * day);
    const renewed = await renew(allowed);
    const current = await renew(accountGrant);
    const { extra: { grantId } } = await oauth.verifyAccessToken(renewed.access_token);
    const live = new Client({ name: 'permission-test', version: '1' });
    await live.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: 'Bearer ' + renewed.access_token } },
    }));
    try {
      await ds.getRepository('User').update(alice.id, { permissions: '[]' });
      const denied = await live.callTool({ name: 'create_api_key', arguments: { name: 'synthetic-denied-key' } });
      assert.equal(denied.isError, true);
      assert.equal(await ds.getRepository('ApiKey').countBy({ name: 'synthetic-denied-key' }), 0);
      const disabled = await fetch(list + '/' + grantId, { method: 'DELETE', headers: management(alice, owned) });
      assert.equal(disabled.status, 200);
      await assert.rejects(oauth.verifyAccessToken(renewed.access_token));
      assert.equal((await refresh(renewed.refresh_token)).status, 400);
      await ds.getRepository('Account').update(owned.id, { owner_user_id: bob.id });
      await assert.rejects(oauth.verifyAccessToken(current.access_token));
      assert.equal((await refresh(current.refresh_token)).status, 400);
    } finally {
      await live.close();
      await ds.getRepository('Account').update(owned.id, { owner_user_id: alice.id });
    }
  });

  await t.test('ChatGPT read-to-write consent preserves refresh through the hour and the next day', async st => {
    let now = initialTime + 270 * day;
    st.mock.method(Date, 'now', () => now);

    async function withClient(credentials, run) {
      const sdk = new Client({ name: 'consent-test', version: '1' });
      const http = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization: 'Bearer ' + credentials.access_token } },
      });
      await sdk.connect(http);
      try { return await run(sdk, http); } finally { await sdk.close(); }
    }
    async function requestActions(readScope, expected) {
      const reading = await grant(client, redirectUri, readScope);
      return withClient(reading, async sdk => {
        const tool = (await sdk.listTools()).tools.find(item => item.name === 'send_session_message');
        assert.deepEqual(tool._meta.securitySchemes[0].scopes, expected);
        const denied = await sdk.callTool({ name: tool.name, arguments: { session_id: 'example', content: 'test' } });
        assert.equal(denied.isError, true);
        const challenge = denied._meta['mcp/www_authenticate'][0];
        const requested = /\bscope="([^"]+)"/.exec(challenge)?.[1];
        assert.equal(requested, expected.join(' '));
        return requested;
      });
    }
    async function readProject(sdk) {
      const result = await sdk.callTool({ name: 'list_projects', arguments: {} });
      assert.ok(!result.isError && result.content[0].text.includes(project.name));
    }

    // A connection without renewal still asks for it when a tool needs new consent.
    assert.equal(await requestActions('awb.read', ['awb.manage', 'offline_access']), 'awb.manage offline_access');
    const online = await grant(client, redirectUri, 'awb.manage', 'allow', false, false);
    assert.equal(typeof online.refresh_token, 'undefined');

    // An app that stored a tool catalog without offline_access keeps requesting these scopes.
    // The owner's approval on the consent screen still makes the connection renewable.
    const catalogScopes = 'awb.read awb.manage awb.keys';
    const stored = await grant(client, redirectUri, catalogScopes, 'allow', false, true);
    assert.equal(stored.scope, 'awb.read awb.manage offline_access');
    now += hour + 1;
    const unapprovedKeys = await token({ grant_type: 'refresh_token', refresh_token: stored.refresh_token, scope: catalogScopes });
    assert.equal((await unapprovedKeys.json()).error, 'invalid_scope');
    const kept = await renew(stored, { scope: 'awb.read awb.manage' });
    assert.equal(kept.scope, 'awb.read awb.manage offline_access');
    await withClient(kept, readProject);

    const requested = await requestActions(scope, ['awb.manage', 'offline_access']);
    // Use independent grants: an early refresh must not mask the old credential's expiry.
    for (const age of [hour - 1, hour, hour + 1, day - 1, day, day + 1]) {
      const granted = await grant(client, redirectUri, requested);
      assert.equal(granted.scope, requested);
      assert.equal(granted.expires_in, 3600);
      assert.equal(typeof granted.refresh_token, 'string');
      await withClient(granted, async (sdk, http) => {
        now += age;
        const response = await sessionRequest(granted.access_token, http.sessionId);
        if (age < hour) {
          assert.equal(response.status, 200);
          await readProject(sdk);
        } else assertInvalidBearer(response);
      });
      const response = await refresh(granted.refresh_token);
      assert.equal(response.status, 200);
      const renewed = await response.json();
      assert.equal(renewed.scope, requested);
      assert.equal(renewed.expires_in, 3600);
      assert.ok(typeof renewed.refresh_token === 'string' && renewed.refresh_token !== granted.refresh_token);
      await withClient(renewed, readProject);
    }
  });

  await t.test('SDK retries a real MCP read after access expires without interactive authorization', { timeout: 30_000 }, async st => {
    const start = initialTime + 300 * day;
    const setTime = calendar(st, start);
    const initial = await grant();
    let stored = initial;
    let expiredRequests = 0;
    let refreshResponses = 0;
    const initialStream = Promise.withResolvers();
    const provider = {
      redirectUrl: new URL(redirectUri),
      clientMetadata: { redirect_uris: [redirectUri], scope },
      clientInformation: () => client,
      tokens: () => stored,
      saveTokens: next => { stored = next; },
      saveCodeVerifier: () => assert.fail('Unexpected authorization code flow'),
      redirectToAuthorization: () => assert.fail('Read required interactive authorization'),
    };
    const sdk = new Client({ name: 'automatic-renewal-test', version: '1' });
    const http = new StreamableHTTPClientTransport(new URL(resource), { authProvider: provider, fetch: async (url, init) => {
      const target = new URL(url);
      assert.equal(target.origin, issuer);
      const response = await fetch(base + target.pathname + target.search, init);
      if (target.pathname === '/mcp' && init.method === 'GET') initialStream.resolve();
      if (target.pathname === '/mcp' && response.status === 401) {
        assertInvalidBearer(response);
        expiredRequests++;
      }
      if (target.href === server.token_endpoint) {
        assert.equal(response.status, 200);
        refreshResponses++;
      }
      return response;
    } });
    await sdk.connect(http);
    try {
      // The SDK starts this GET in the background after initialization. Finish
      // that handshake at the original time before advancing the OAuth clock.
      await initialStream.promise;
      setTime(start + hour);
      const result = await sdk.callTool({ name: 'list_projects', arguments: {} });
      assert.ok(!result.isError && result.content[0].text.includes(project.name));
      assert.equal(expiredRequests, 1);
      assert.equal(refreshResponses, 1);
      assert.ok(stored.refresh_token && stored.refresh_token !== initial.refresh_token);
    } finally { await sdk.close(); }
  });

  await t.test('owner can distinguish missing refresh from a reused refresh without exposing credentials', async st => {
    const start = initialTime + 330 * day;
    const setTime = calendar(st, start);
    const overview = async (user = alice, account = owned) => {
      const response = await fetch(list, { headers: management(user, account) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const online = await grant(client, redirectUri, 'awb.read');
    const current = await grant();
    const onlineId = (await oauth.verifyAccessToken(online.access_token)).extra.grantId;
    const currentId = (await oauth.verifyAccessToken(current.access_token)).extra.grantId;
    const status = (view, id) => view.connections.find(connection => connection.id === id)?.refresh_status;
    const initial = await overview();
    assert.equal(status(initial, onlineId), 'access_only');
    assert.equal(status(initial, currentId), 'issued');
    const rotated = await renew(current);
    assert.equal(status(await overview(), currentId), 'rotated');

    const otherGrant = await grant();
    await renew(otherGrant);
    const revoke = await fetch(base + new URL(server.revocation_endpoint).pathname, { method: 'POST',
      body: new URLSearchParams({ client_id: client.client_id, token: otherGrant.refresh_token }) });
    assert.equal(revoke.status, 200);
    const wrongSignature = current.refresh_token.replace(/\.[a-f0-9]{64}$/, '.' + '0'.repeat(64));
    assert.equal((await refresh(wrongSignature)).status, 400);
    assert.deepEqual((await overview()).recent_failures, []);

    setTime(start + hour);
    assertInvalidBearer(await sessionRequest(online.access_token));
    assert.equal((await refresh(current.refresh_token)).status, 400);
    assert.equal((await refresh(current.refresh_token)).status, 400);
    assertInvalidBearer(await sessionRequest(rotated.access_token));
    const recent = (await overview()).recent_failures;
    assert.deepEqual(recent.map(row => row.reason).sort(), ['access_expired_without_refresh', 'refresh_reused']);
    for (const item of recent) {
      assert.deepEqual(Object.keys(item).sort(), ['at', 'client_name', 'reason']);
      assert.equal(item.client_name, client.client_name);
      assert.equal(new Date(item.at).getTime(), start + hour);
    }
    const secondAccount = await createAccount(app, getDataSourceToken, 'another owned account', { ownerUserId: alice.id });
    assert.deepEqual((await overview(alice, secondAccount)).recent_failures, []);
    assert.deepEqual((await overview(bob, other)).recent_failures, []);
    setTime(start + hour + day + 1);
    assert.deepEqual((await overview()).recent_failures, []);
  });

  await t.test('connection history survives reopening the database and is scoped to its owner and account', async st => {
    const start = initialTime + 365 * day;
    const setTime = calendar(st, start);
    const first = await grant();
    const id = (await oauth.verifyAccessToken(first.access_token)).extra.grantId;

    setTime(start + hour);
    await Promise.all([sessionRequest(first.access_token), sessionRequest(first.access_token)]).then(results => results.forEach(assertInvalidBearer));
    const wrongSignature = first.refresh_token.replace(/\.[a-f0-9]{64}$/, '.' + '0'.repeat(64));
    assert.equal((await refresh(wrongSignature)).status, 400);
    assert.equal((await token({ client_id: claude.client_id, client_secret: claude.client_secret, grant_type: 'refresh_token', refresh_token: first.refresh_token })).status, 400);
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, scope: 'untrusted-scope-string' })).status, 400);
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, resource: issuer + '/other' })).status, 400);

    setTime(start + hour + 1);
    await renew(first, { scope: 'awb.read' });
    setTime(start + hour + 2);
    assert.equal((await refresh(first.refresh_token)).status, 400);
    const second = await grant();
    const secondId = (await oauth.verifyAccessToken(second.access_token)).extra.grantId;
    await oauth.disconnect(secondId, alice.id, owned.id);

    // Reopen the saved SQLite file or a fresh PostgreSQL connection. No existing
    // service instance or in-memory replay cache can supply this history.
    const { DataSource } = await import('typeorm');
    const reopened = await new DataSource({ ...ds.options, synchronize: false, migrations: [], subscribers: [],
      entities: [grants.metadata.target, ds.getRepository('McpOAuthActivity').metadata.target] }).initialize();
    try {
      const { AccountAccessService } = await import('../dist/services/account-access.service.js');
      const reader = new McpOAuthService(reopened.getRepository('McpOAuthGrant'), ds.getRepository('Account'), app.get(AccountAccessService));
      const view = await reader.diagnostics(alice.id, owned.id);
      assert.ok(!view.connections.some(row => [id, secondId].includes(row.id)));
      const events = view.events.filter(event => event.grant_id === id);
      assert.deepEqual(events.map(event => [event.outcome, event.requested_scope]).sort(), [
        ['issued', null], ['access_expired', null], ['invalid_scope', 'without_offline_access'],
        ['invalid_target', 'omitted'], ['refreshed', 'without_offline_access'], ['refresh_reused', 'omitted'],
      ].sort());
      for (const event of events) {
        assert.deepEqual(Object.keys(event).sort(), ['at', 'client_name', 'grant_id', 'outcome', 'requested_scope']);
        assert.equal(event.client_name, 'ChatGPT');
      }
      assert.deepEqual(view.events.filter(event => event.grant_id === secondId).map(event => event.outcome).sort(), ['issued', 'revoked']);
      assert.deepEqual(await reader.diagnostics(bob.id, owned.id), { connections: [], events: [] });
      assert.deepEqual(await reader.diagnostics(alice.id, other.id), { connections: [], events: [] });
      assert.deepEqual(await reader.diagnostics(bob.id, other.id), { connections: [], events: [] });
      const secondAccount = await createAccount(app, getDataSourceToken, 'other history', { ownerUserId: alice.id });
      assert.deepEqual(await reader.diagnostics(alice.id, secondAccount.id), { connections: [], events: [] });
    } finally {
      await reopened.destroy();
    }
    setTime(start + 8 * day);
    assert.deepEqual((await oauth.diagnostics(alice.id, owned.id)).events, []);
    await oauth.pruneActivity();
    assert.equal(await ds.getRepository('McpOAuthActivity').countBy({ grant_id: id }), 0);
  });
});
