// Media RPCs must carry the host account in both the SSE envelope and payload.
// An empty payload account used to pass server routing but be dropped by the
// manager's ownership guard, leaving every file preview waiting for a timeout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';

process.env.AGENT_DEV_MODE = 'false';

async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for manager connectivity');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('session media reaches only its owning host with account-scoped RPCs', async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const { AgentConnectivityRegistry } = await import('../dist/services/agent-connectivity.registry.js');
  const connectivity = app.get(AgentConnectivityRegistry);
  const owner = await createUser(app, getDataSourceToken, { name: 'media-owner', role: 'admin' });
  const stranger = await createUser(app, getDataSourceToken, { name: 'media-stranger', role: 'admin' });
  const account = await createAccount(app, getDataSourceToken, 'media-owner', { ownerUserId: owner.id });
  const foreign = await createAccount(app, getDataSourceToken, 'media-stranger', { ownerUserId: stranger.id });
  const agent = await createAgent(app, getDataSourceToken, account.id, { name: 'media-host', type: 'codex' });
  const other = await createAgent(app, getDataSourceToken, foreign.id, { name: 'other-host', type: 'codex' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  const otherKey = runtimeHostKeyForAgent(other.id);
  const headers = {
    Authorization: `Bearer ${app.get(AuthService).createSession(owner.id)}`,
    // An ambient header must not replace the host's verified owner.
    'X-Account-Id': foreign.id,
  };
  const strangerHeaders = {
    Authorization: `Bearer ${app.get(AuthService).createSession(stranger.id)}`,
    'X-Account-Id': account.id,
  };
  const base = `http://127.0.0.1:${port}`;
  const sessionPath = `/api/agent-sessions/hosts/${managerId}/codex/sessions/native%3Amedia-test`;
  const post = (path, key, body) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const heartbeat = await post('/api/agent/instance-heartbeat', managerKey, {
    instance_id: 'media-host-instance', agent_id: managerId, host_id: managerId,
    mode: 'manager', hostname: 'media-host', plugin_version: 'test', cli: 'codex',
    cli_adapters: ['codex'], acp_session_clis: ['codex'], pid: 1, started_at: new Date().toISOString(),
  });
  assert.equal(heartbeat.status, 201, await heartbeat.text());

  let stream = await openSseStream(port, managerKey);
  const otherStream = await openSseStream(port, otherKey);
  t.after(() => { stream.close(); otherStream.close(); });
  const requests = [];
  const onRequest = request => requests.push(request);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const samples = [
    { name: 'stored image', op: 'image', suffix: '/image/image-ref', bytes: png },
    // Stored media is opaque here: its MIME belongs to the transcript event.
    { name: 'stored video', op: 'image', suffix: '/image/video-ref', bytes: Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex') },
    { name: 'local image', op: 'local_image', path: './shots/result.png', mime: 'image/png', bytes: png },
    { name: 'HTML report', op: 'local_image', path: './report.html', mime: 'text/html', bytes: Buffer.from('<h1>Result</h1>') },
    { name: 'Markdown report', op: 'local_image', path: './notes.md', mime: 'text/markdown', bytes: Buffer.from('# Result\n') },
    // 영상은 조각으로 온다 — 206 + 파일 크기·위치를 함께 싣는다.
    {
      name: 'local video', op: 'local_video', endpoint: 'local-video', path: './out/demo.mp4', mime: 'video/mp4', status: 206,
      bytes: Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex'), extra: { size: 24, offset: 0, mtime_ms: 1 },
    },
    {
      name: 'local 3D model', op: 'local_model', endpoint: 'local-model', path: './.awb/3d/pen-tray.step', mime: 'model/step', status: 206,
      bytes: Buffer.from('ISO-10303-21;'), extra: { size: 13, offset: 0, mtime_ms: 1 },
    },
  ];
  const urlFor = sample => `${base}${sessionPath}${sample.suffix || `/${sample.endpoint || 'local-image'}?${new URLSearchParams({ path: sample.path, cwd: '/srv/work' })}`}`;
  const resultFor = sample => ({ base64: sample.bytes.toString('base64'), mime_type: sample.mime, ...(sample.extra || {}) });

  for (const sample of samples) {
    await t.test(sample.name, async () => {
      const pending = fetch(urlFor(sample), { headers });
      const { data: frame } = await stream.waitFor('agent_session_request', event => event.payload.op === sample.op);
      const request = frame.payload;
      const spoof = await post(`/api/agent/sessions/rpc/${request.request_id}`, otherKey, {
        manager_id: other.manager_agent_id, ok: true, result: { base64: 'c3Bvb2Y=' },
      });
      assert.equal(spoof.status, 404, 'another host cannot answer the file request');
      const reply = await post(`/api/agent/sessions/rpc/${request.request_id}`, managerKey, {
        manager_id: managerId, ok: true, result: resultFor(sample),
      });
      assert.equal(reply.status, 200, await reply.text());
      const response = await pending;
      assert.equal(response.status, sample.status || 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), sample.bytes);
      assert.equal(response.headers.get('content-type'), sample.mime || 'application/octet-stream');
      if (sample.mime === 'text/html') assert.equal(response.headers.get('content-security-policy'), 'sandbox');
      assert.equal(frame.account_id, account.id, 'wire account matches the authenticated host');
      assert.equal(frame.scope.account_id, account.id, 'routing scope matches the authenticated host');
      assert.equal(request.account_id, account.id, 'the manager rejects missing/empty payload ownership');
      assert.equal(request.session_id, 'native:media-test');
      if (sample.path) {
        assert.equal(request.image_path, sample.path);
        assert.equal(request.cwd, '/srv/work');
      }
      if (sample.status === 206) assert.equal(request.offset, 0, 'the chunk position survives the SSE wire mapping');
    });
  }

  await t.test('another account cannot read either media endpoint', async () => {
    const before = requests.length;
    for (const sample of [samples[0], samples[2], samples[5], samples[6]]) {
      const denied = await fetch(urlFor(sample), { headers: strangerHeaders });
      assert.equal(denied.status, 403, await denied.text());
    }
    assert.equal(requests.length, before, 'forbidden reads never reach a host');
    assert.equal(otherStream.snapshot().some(frame => frame.event === 'agent_session_request'), false);
  });

  await t.test('HTML media is scoped to a login, report, host and exact file, including byte ranges', async () => {
    const frame = await fetch(base + '/api/agent-sessions/report-frame');
    assert.equal(frame.status, 200);
    assert.match(frame.headers.get('content-security-policy'), /sandbox allow-scripts;/);
    assert.match(frame.headers.get('content-security-policy'), /connect-src 'none'; frame-src 'none'/);
    assert.doesNotMatch(frame.headers.get('content-security-policy'), /allow-same-origin|unsafe-eval/);
    const route = base + sessionPath + '/report-media';
    const open = (auth, assets = ['images/a.png', 'movie.webm']) => fetch(route, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ report: './out/index.html', assets }),
    });
    const before = requests.length;
    assert.equal((await open(strangerHeaders)).status, 403);
    for (const name of ['../x.png', 'a/%2e%2e/a.png', '/x.png', 'file:///x.png', 'a.html']) {
      assert.equal((await open(headers, [name])).status, 400);
    }
    const issued = await open(headers);
    assert.equal(issued.status, 201);
    const { id, files } = await issued.json();
    assert.equal(files.length, 2);
    assert.match(id, /^[a-f0-9]{48}$/);
    const url = (id, file) => base + '/api/agent-sessions/report-media/' + id + '/' + file;
    const image = url(id, files[0]);
    const video = url(id, files[1]);
    assert.equal((await fetch(url(id, 'movie.webm'))).status, 404);
    assert.equal((await fetch(url(id, 'assets/images/a.png'))).status, 404, 'static grants cannot resolve names');
    assert.equal((await fetch(image, { headers: strangerHeaders })).status, 404);
    assert.equal((await fetch(video, { headers: { 'Sec-Fetch-Dest': 'document' } })).status, 404);
    assert.equal((await fetch(video, { headers: { Range: 'bytes=7-5' } })).status, 416);
    assert.equal(requests.length, before);

    async function respond(name, offset, length, bytes, mime, size = bytes.length) {
      const { data: frame } = await stream.waitFor('agent_session_request',
        event => event.payload.op === 'report_media' && event.payload.image_path === name && event.payload.offset === offset);
      const rpc = frame.payload;
      assert.equal(frame.scope.account_id, account.id);
      assert.equal(rpc.account_id, account.id);
      assert.equal(rpc.session_id, 'native:media-test');
      assert.equal(rpc.report_path, './out/index.html');
      assert.equal(rpc.length, length);
      const reply = await post('/api/agent/sessions/rpc/' + rpc.request_id, managerKey, {
        manager_id: managerId, ok: true,
        result: { base64: bytes.toString('base64'), mime_type: mime, size, offset, mtime_ms: 5 },
      });
      assert.equal(reply.status, 200, await reply.text());
    }
    const imagePending = fetch(image, { headers: { 'Sec-Fetch-Dest': 'image' } });
    const chunk = 2 * 1024 * 1024;
    await respond('images/a.png', 0, chunk, png, 'image/png');
    const photo = await imagePending;
    assert.equal(photo.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(photo.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), png);
    const pending = fetch(video, { headers: { 'Sec-Fetch-Dest': 'video', Range: 'bytes=5-12' } });
    await respond('movie.webm', 5, 8, Buffer.alloc(8, 1), 'video/webm', 20);
    const partial = await pending;
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 5-12/20');
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), Buffer.alloc(8, 1));
    const body = fetch(video, { headers: { Range: 'bytes=0-' } }).then(res => res.arrayBuffer());
    await respond('movie.webm', 0, chunk, Buffer.alloc(chunk), 'video/webm', chunk + 3);
    await respond('movie.webm', chunk, 3, Buffer.from('end'), 'video/webm', chunk + 3);
    assert.equal(Buffer.from(await body).subarray(chunk).toString(), 'end');

    assert.equal((await fetch(route + '/' + id, { method: 'DELETE', headers })).status, 204);
    assert.equal((await fetch(image)).status, 404);
    assert.equal((await open(strangerHeaders, [])).status, 403);
    const dynamic = await (await open(headers, [])).json();
    assert.deepEqual(dynamic.files, []);
    const media = name => url(dynamic.id, 'assets/' + name);
    const previous = requests.length;
    for (const name of ['%2e%2e%2foutside.png', '..%5Coutside.png', 'x%2fy.png', '%252e%252e/foo.png',
      '.secret/a.png', 'D%3A/private.jpg', 'x.png%3Aother.png', 'x.svg', 'index.html']) {
      assert.equal((await fetch(media(name))).status, 404, name);
    }
    const asset = media('photos/scan%201.png');
    assert.equal((await fetch(asset, { headers: strangerHeaders })).status, 404);
    assert.equal((await fetch(asset, { headers: { 'Sec-Fetch-Dest': 'script' } })).status, 404);
    assert.equal(requests.length, previous);
    const render = fetch(asset, { headers: { 'Sec-Fetch-Dest': 'image' } });
    await respond('photos/scan 1.png', 0, chunk, png, 'image/png');
    assert.deepEqual(Buffer.from(await (await render).arrayBuffer()), png);
    assert.equal((await fetch(route + '/' + dynamic.id, { method: 'DELETE', headers })).status, 204);
    assert.equal((await fetch(asset)).status, 404);
    const login = app.get(AuthService).createSession(owner.id);
    const second = await (await open({ Authorization: 'Bearer ' + login })).json();
    app.get(AuthService).destroySession(login);
    assert.equal((await fetch(url(second.id, second.files[0]))).status, 403);
    assert.equal(otherStream.snapshot().some(frame => frame.event === 'agent_session_request'), false);
  });

  for (const sample of [samples[0], samples[2], samples[5]]) {
    await t.test(`${sample.op} keeps ownership when redelivered after reconnect`, async () => {
      stream.close();
      await waitFor(() => !connectivity.isReachable(managerId));
      const before = requests.length;
      const pending = fetch(urlFor(sample), { headers });
      await waitFor(() => requests.length > before);
      const first = requests[before];
      stream = await openSseStream(port, managerKey);
      const { data: frame } = await stream.waitFor('agent_session_request', event => event.payload.request_id === first.request_id);
      const reply = await post(`/api/agent/sessions/rpc/${first.request_id}`, managerKey, {
        manager_id: managerId, ok: true, result: resultFor(sample),
      });
      assert.equal(reply.status, 200, await reply.text());
      const response = await pending;
      assert.equal(response.status, sample.status || 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), sample.bytes);
      assert.equal(first.account_id, account.id);
      assert.equal(frame.payload.account_id, account.id);
      assert.equal(frame.scope.account_id, account.id);
      assert.equal(frame.account_id, account.id);
    });
  }
});
