import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createUser } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { mcpRequestPreview } from '../dist/modules/mcp/shared/request-preview.js';

test('Library tools over Streamable HTTP share the web library and enforce its account boundary', { timeout: 120000 }, async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await closeTestApp(app);
  });
  const owner = await createUser(app, token, { name: 'library-owner', role: 'user' });
  const other = await createUser(app, token, { name: 'library-other', role: 'admin' });
  const mine = await createAccount(app, token, 'my-library', { ownerUserId: owner.id });
  const theirs = await createAccount(app, token, 'other-library', { ownerUserId: other.id });
  const baseUrl = `http://127.0.0.1:${port}`;
  const connect = apiKey => {
    const client = new McpClient({ baseUrl, apiKey });
    clients.push(client);
    return client;
  };
  const clientFor = async (account, scope) => {
    const host = await createAgent(app, token, account.id, { type: 'manager' });
    const key = await createApiKey(app, token, host.id, { scope, accountId: account.id, hostId: host.id });
    return connect(key.raw_key);
  };
  const full = await clientFor(mine, 'full');
  const read = await clientFor(mine, 'read');
  const foreign = await clientFor(theirs, 'full');
  const headers = { Authorization: 'Bearer ' + app.get(modules.AuthService).createSession(owner.id), 'X-Account-Id': mine.id };
  const ok = async (client, name, args) => {
    const value = await client.callTool(name, args);
    assert.ok(value && !value.isError, name + ' ' + JSON.stringify(value?.error));
    return value;
  };
  const denied = async (client, name, args, expected) => {
    const value = await client.callTool(name, args);
    assert.equal(value.isError, true, name);
    if (expected) assert.match(JSON.stringify(value), expected);
  };
  const tools = (await full.listTools()).filter(tool => tool.name.includes('library'));
  assert.deepEqual(tools.map(t => t.name).sort(), [
    'create_library_item', 'delete_library_item', 'download_library_file',
    'get_latest_library_app', 'get_library_item', 'list_library_items',
  ]);
  await denied(read, 'get_latest_library_app', {}, /no_app_published/);
  const bytes = randomBytes(31);
  const upload = { title: '  Android  ', version: '9', file_name: '설치.APK', file_data: bytes.toString('base64') };
  const preview = mcpRequestPreview({ method: 'tools/call', params: { name: 'create_library_item', arguments: upload } });
  assert.ok(!preview.includes(upload.file_data) && !preview.includes(upload.file_name));
  await denied(read, 'create_library_item', upload, /full.scope/);
  await denied(full, 'create_library_item', { ...upload, file_data: 'not-base64!' }, /invalid_base64/);
  await denied(full, 'create_library_item', { ...upload, account_id: theirs.id }, /Unauthorized/);
  assert.equal(await ds.getRepository('Resource').countBy({ account_id: mine.id, type: 'library_file' }), 0);

  const item = await ok(full, 'create_library_item', { ...upload, created_by: other.id });
  assert.equal(item.created_by, owner.id);
  assert.equal(item.title, 'Android');
  assert.equal(item.kind, 'app');
  assert.equal(item.size, bytes.length);
  assert.equal(item.file_data, undefined);
  const ref = { item_id: item.id };
  assert.deepEqual(await ok(read, 'get_library_item', ref), item);
  assert.deepEqual(await ok(read, 'get_latest_library_app', {}), item);
  const list = await fetch(baseUrl + '/api/library?account_id=' + mine.id, { headers });
  assert.deepEqual((await list.json()).items, [item]);
  assert.equal(item.download_path, '/api/resources/' + item.resource_id + '/raw?download=1');
  const download = await fetch(baseUrl + item.download_path, { headers });
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);

  const chunks = [];
  for (let offset = 0; offset !== null;) {
    const part = await ok(read, 'download_library_file', { ...ref, offset, limit: 5 });
    assert.equal(part.offset, offset);
    chunks.push(Buffer.from(part.file_data, 'base64'));
    assert.equal(part.next_offset, offset + 5 < bytes.length ? offset + 5 : null);
    offset = part.next_offset;
  }
  assert.deepEqual(Buffer.concat(chunks), bytes);
  await denied(read, 'download_library_file', { ...ref, offset: bytes.length }, /416/);
  await denied(read, 'delete_library_item', ref, /full.scope/);
  for (const name of ['get_library_item', 'download_library_file', 'delete_library_item']) {
    await denied(foreign, name, ref, /not_found/);
  }
  assert.deepEqual((await ok(foreign, 'list_library_items', {})).items, []);
  const link = { title: 'Copy', resource_id: item.resource_id, kind: 'file' };
  await denied(foreign, 'create_library_item', link, /Unauthorized/);
  await denied(full, 'create_library_item', { ...upload, ...link }, /invalid_source/);
  const resources = ds.getRepository('Resource');
  const global = await resources.save(resources.create({ name: 'global', file_data: upload.file_data, account_id: null }));
  await denied(full, 'create_library_item', { ...link, resource_id: global.id }, /resource_not_found/);

  // Force a different upload time even on SQLite, whose CURRENT_TIMESTAMP has second precision.
  await ds.getRepository('LibraryItem').update({ id: item.id }, { created_at: new Date('2020-01-01') });
  const copy = await ok(full, 'create_library_item', link);
  assert.equal(copy.kind, 'file');
  const page = await ok(read, 'list_library_items', { limit: 1 });
  assert.deepEqual(page, { items: [copy], next_offset: 1 });
  assert.equal((await ok(read, 'list_library_items', { offset: page.next_offset })).items[0].id, item.id);
  assert.equal((await ok(read, 'list_library_items', { kind: 'app' })).items.length, 1);
  assert.equal((await ok(read, 'get_latest_library_app')).id, item.id);
  await ok(full, 'delete_library_item', ref);
  assert.equal((await ok(read, 'download_library_file', { item_id: copy.id })).file_data, upload.file_data);
  await ok(full, 'delete_library_item', { item_id: copy.id });
  assert.equal(await resources.findOneBy({ id: item.resource_id }), null);

  await t.test('A raw web upload larger than the inline limit can be published and read in small ranges', async () => {
    const large = Buffer.alloc(6 * 1024 * 1024 + 2, 0xfb);
    const response = await fetch(baseUrl + '/api/resources/upload?type=library_file&account_id=' + mine.id, {
      method: 'POST', headers: { ...headers, 'X-File-Name': 'large.apk', 'Content-Type': 'application/octet-stream' },
      body: large,
    });
    assert.equal(response.status, 201);
    const resource = await response.json();
    const published = await ok(full, 'create_library_item', { resource_id: resource.id, title: 'Large app' });
    assert.equal(published.size, large.length);
    assert.equal(published.file_data, undefined);
    const item_id = published.id;
    const part = await ok(read, 'download_library_file', { item_id, offset: large.length - 4 });
    assert.equal(part.next_offset, null);
    assert.equal(part.file_data, large.subarray(-4).toString('base64'));
    await ok(full, 'delete_library_item', { item_id });
  });

  await t.test('Owner app connection needs awb.manage and cannot switch accounts', async st => {
    const previousIssuer = process.env.AWB_PUBLIC_URL;
    const issuer = 'https://library.example.org';
    process.env.AWB_PUBLIC_URL = issuer;
    st.after(() => {
      if (previousIssuer === undefined) delete process.env.AWB_PUBLIC_URL;
      else process.env.AWB_PUBLIC_URL = previousIssuer;
    });
    const grant = async scope => {
      const access = 'awbo_' + randomBytes(32).toString('base64url');
      const expiry = new Date(Date.now() + 3600000);
      await ds.getRepository('McpOAuthGrant').insert({
        id: randomUUID(), user_id: owner.id, account_id: mine.id, client_id: 'library-test', client_name: 'test',
        resource: issuer + '/mcp', scope, access_hash: createHash('sha256').update(access).digest('hex'),
        access_expires_at: expiry, expires_at: expiry, renewable: true, refresh_version: 1,
      });
      return connect(access);
    };
    await denied(await grant('awb.read'), 'list_library_items', {});
    const delegated = await grant('awb.manage');
    await denied(delegated, 'list_library_items', { account_id: theirs.id }, /Unauthorized/);
    const published = await ok(delegated, 'create_library_item', upload);
    assert.equal(published.created_by, owner.id);
    assert.deepEqual(await ok(read, 'get_latest_library_app'), published);
    await ok(delegated, 'delete_library_item', { item_id: published.id });
  });
});
