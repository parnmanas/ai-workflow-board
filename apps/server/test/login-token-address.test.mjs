// Proxies and logs keep the address of a request, so no login token or host key may be needed in one, and the server must hide
// the value when an older client still sends it that way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lastValueFrom, of } from 'rxjs';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createUser } from './helpers/fixtures.mjs';
import { LogService } from '../dist/services/log.service.js';
import { RequestLoggerInterceptor } from '../dist/common/interceptors/request-logger.interceptor.js';

test('the stream and attachments accept a header or the login cookie, and no log keeps a token from an address', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const { getDataSourceToken, AuthService } = modules;
  const user = await createUser(app, getDataSourceToken, { role: 'admin' });
  const account = await createAccount(app, getDataSourceToken, 'login-address', { ownerUserId: user.id });
  const host = await createAgent(app, getDataSourceToken, account.id, { name: 'host', type: 'manager' });
  const hostKey = (await createApiKey(app, getDataSourceToken, host.id, { accountId: account.id, label: 'host' })).raw_key;
  const login = app.get(AuthService).createSession(user.id);
  const resources = app.get(getDataSourceToken()).getRepository('Resource');
  const file = await resources.save(resources.create({
    account_id: account.id, name: 'note.txt', type: 'comment_attachment', file_name: 'note.txt', file_mimetype: 'text/plain',
    file_data: Buffer.from('private').toString('base64'), tags: '[]',
  }));

  const open = async (path, headers = {}, init = {}) => {
    const stop = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers, signal: stop.signal });
    const seen = { status: res.status, vary: res.headers.get('vary') ?? '', type: res.headers.get('content-type') ?? '' };
    if (!seen.type.includes('event-stream')) seen.body = await res.text();
    stop.abort();
    return seen;
  };
  const cookie = { Cookie: `theme=dark; awb_login=${login}; other=1` };
  const STREAM = '/api/events/stream';
  const RAW = `/api/resources/${file.id}/raw`;

  for (const [who, headers] of [['host key', { Authorization: `Bearer ${hostKey}` }], ['login', { Authorization: `Bearer ${login}` }], ['cookie', cookie]]) {
    const stream = await open(STREAM, headers);
    assert.equal(stream.status, 200, `stream with ${who}`);
    assert.match(stream.type, /text\/event-stream/);
  }
  assert.equal((await open(STREAM)).status, 401);
  assert.equal((await open(STREAM, { Cookie: 'awb_login=not-a-session' })).status, 401);

  const raw = await open(RAW, cookie);
  assert.deepEqual([raw.status, raw.body], [200, 'private']);
  assert.match(raw.vary, /Cookie/, 'the next login on this browser must not get the cached copy');
  // A reverse proxy may ask for its own Basic login; the browser then sends that header with every request.
  assert.equal((await open(RAW, { ...cookie, Authorization: 'Basic dXNlcjpwYXNz' })).status, 200);
  assert.equal((await open(RAW)).status, 401);

  // The browser attaches the cookie by itself, so it opens these two addresses and nothing else.
  assert.equal((await open('/api/auth/me', cookie)).status, 401);
  assert.equal((await open(`/api/resources/upload?account_id=${account.id}`, { ...cookie, 'Content-Type': 'text/plain' }, { method: 'POST', body: 'x' })).status, 401);

  // Agent managers before this change, and pages that use another server.
  assert.equal((await open(`${STREAM}?token=${hostKey}`)).status, 200);
  assert.equal((await open(`${RAW}?download=1&token=${login}`)).status, 200);
  assert.equal((await open(`/api/resources/missing/raw?token=${login}&download=1`)).status, 404);
  assert.equal((await open(`${STREAM}?token=wrong-${hostKey}`)).status, 401);
  const logs = app.get(LogService);
  // main.ts installs the request log; the app in this test runs without it.
  const originalUrl = `${RAW}?download=1&token=${login}`;
  await lastValueFrom(new RequestLoggerInterceptor(logs).intercept(
    { switchToHttp: () => ({ getRequest: () => ({ method: 'GET', path: RAW, originalUrl, url: originalUrl, headers: {} }), getResponse: () => ({ statusCode: 200, getHeaders: () => ({}) }) }) },
    { handle: () => of(null) },
  ));
  const lines = logs.query({}).map((entry) => JSON.stringify(entry));
  assert.ok(lines.some((line) => line.includes(`${RAW}?download=1&token=***`)), 'the request is logged with its other parameters');
  assert.ok(lines.some((line) => line.includes(`${STREAM}?token=***`)), 'a refused stream is logged too');
  assert.deepEqual(lines.filter((line) => line.includes(login) || line.includes(hostKey)), []);
});
