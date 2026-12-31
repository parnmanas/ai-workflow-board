import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createUser } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';

const { MemoService } = await import('../dist/modules/memos/memo.service.js');
const { decryptRowForExport, reencryptRowForImport } = await import('../dist/modules/migration/migration-crypto.js');
const { mcpRequestPreview } = await import('../dist/modules/mcp/shared/request-preview.js');
const { setConfiguredPublicUrl } = await import('../dist/common/public-url.js');

const PART = 2 * 1024 * 1024;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const row = (id, name = 'file') => `![${name}](memo-file:${id})`;

describe('Memos', { timeout: 180_000 }, () => {
  let app, ds, modules, base, owner, other, account, foreign, host, foreignHost;
  const clients = [];

  const login = (user, byPerson = true) => app.get(modules.AuthService).createSession(user.id, byPerson);
  const as = (token, accountId = account.id) => async (method, address, body, headers = {}) => {
    const binary = Buffer.isBuffer(body);
    const response = await fetch(`${base}/api/memos${address}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'X-Account-Id': accountId, ...(body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }), ...headers },
      body: body === undefined || binary ? body : JSON.stringify(body),
    });
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, headers: response.headers, body: type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
  const put = async (call, memoId, bytes, info = {}) => {
    const file = (await call('POST', `/${memoId}/files`, { name: 'clip.mp4', mime: 'video/mp4', size: bytes.length, ...info })).body;
    const parts = Array.from({ length: Math.ceil(bytes.length / file.chunk_size) }, (_, seq) =>
      call('PUT', `/files/${file.id}/chunks/${seq}`, bytes.subarray(seq * file.chunk_size, (seq + 1) * file.chunk_size)));
    const answers = await Promise.all(parts);
    assert.deepEqual(answers.map(answer => answer.status), answers.map(() => 200));
    assert.equal(answers.filter(answer => answer.body.ready).length, 1, 'ready exactly once, with the last part');
    return file;
  };
  const mcp = async (hostRow, accountId, scope = 'full') => {
    const key = await createApiKey(app, modules.getDataSourceToken, hostRow.id, { scope, accountId, hostId: hostRow.id });
    const client = new McpClient({ baseUrl: base, apiKey: key.raw_key });
    clients.push(client);
    return client;
  };
  const tool = async (client, name, args) => {
    const value = await client.callTool(name, args);
    assert.ok(value && !value.isError, `${name} ${JSON.stringify(value)}`);
    return value;
  };

  before(async () => {
    const booted = await bootApp({ port: 0 });
    ({ app, modules } = booted);
    base = `http://127.0.0.1:${booted.port}`;
    setConfiguredPublicUrl(base);
    ds = app.get(modules.getDataSourceToken());
    owner = await createUser(app, modules.getDataSourceToken, { name: 'memo-owner', role: 'user' });
    other = await createUser(app, modules.getDataSourceToken, { name: 'memo-other', role: 'admin' });
    account = await createAccount(app, modules.getDataSourceToken, 'memo-mine', { ownerUserId: owner.id });
    foreign = await createAccount(app, modules.getDataSourceToken, 'memo-theirs', { ownerUserId: other.id });
    host = await createAgent(app, modules.getDataSourceToken, account.id, { type: 'manager', name: 'desk' });
    foreignHost = await createAgent(app, modules.getDataSourceToken, foreign.id, { type: 'manager' });
  });
  after(async () => {
    setConfiguredPublicUrl('');
    for (const client of clients) await client.close().catch(() => {});
    await closeTestApp(app);
  });

  test('a memo is written, found, changed, ticked off, thrown away and brought back by its owner only', async () => {
    const me = as(login(owner));
    const text = '우유 사기 100%_할인\r\n- [ ] 우유\r\n- [ ] 빵\n\n끝';
    const memo = (await me('POST', '', { title: '  장보기   목록 ', body: text, color: 'yellow', labels: ['집', ' #집', '쇼핑'], pinned: true })).body;
    assert.equal(memo.title, '장보기 목록');
    assert.equal(memo.body, text.replace(/\r\n/g, '\n'));
    assert.deepEqual([memo.labels, memo.color, memo.pinned, memo.revision, memo.checks], [['집', '쇼핑'], 'yellow', true, 1, { done: 0, total: 2 }]);
    const plain = (await me('POST', '', { body: 'second' })).body;

    const names = async query => (await me('GET', `?${query}`)).body.memos.map(item => item.id);
    assert.deepEqual(await names(''), [memo.id, plain.id], 'pinned first');
    assert.deepEqual(await names(`q=${encodeURIComponent('빵 장보기')}`), [memo.id], 'every word, anywhere');
    assert.deepEqual(await names(`q=${encodeURIComponent('100%_할')}`), [memo.id], 'signs of LIKE are ordinary signs');
    assert.deepEqual(await names(`q=${encodeURIComponent('100x')}`), []);
    assert.deepEqual(await names(`label=${encodeURIComponent('쇼핑')}`), [memo.id]);
    const page = (await me('GET', '?limit=1')).body;
    assert.deepEqual([page.memos.length, page.next_offset, page.labels], [1, 1, [{ name: '쇼핑', count: 1 }, { name: '집', count: 1 }]]);

    // A second writer that saw revision 1 must not wipe out what the first one wrote; pinning is no such change.
    const saved = (await me('PATCH', `/${memo.id}`, { revision: 1, body: '- [ ] 우유\n- [ ] 빵' })).body;
    assert.equal(saved.revision, 2);
    assert.deepEqual((await me('PATCH', `/${memo.id}`, { revision: 1, body: 'lost' })).body, { error: 'memo_changed' });
    assert.equal((await me('PATCH', `/${memo.id}`, { revision: 1, body: '- [ ] 우유\n- [ ] 빵' })).body.revision, 2, 'the same text again is no conflict');
    assert.equal((await me('PATCH', `/${memo.id}`, { pinned: false, color: '' })).body.revision, 2);

    // Ticking a row off on a card: found by its words when the lines have moved, and the memo stays in its place.
    const ticked = (await me('POST', `/${memo.id}/check`, { line: 0, text: '빵', checked: true })).body;
    assert.deepEqual([ticked.body, ticked.checks, ticked.edited_at], ['- [ ] 우유\n- [x] 빵', { done: 1, total: 2 }, saved.edited_at]);
    assert.equal((await me('POST', `/${memo.id}/check`, { line: 0, text: '과자', checked: true })).status, 409);

    for (const [method, address, body] of [['GET', `/${memo.id}`], ['PATCH', `/${memo.id}`, { title: 'x' }], ['DELETE', `/${memo.id}`]]) {
      assert.equal((await as(login(other), foreign.id)(method, address, body)).status, 404, `${method} by another user, even an administrator`);
    }
    assert.deepEqual((await as(login(other), foreign.id)('GET', '')).body.memos, []);
    assert.equal((await as('nonsense')('GET', '')).status, 401);
    assert.equal((await me('PATCH', `/${memo.id}`, { colour: 'x' })).status, 400);
    assert.equal((await as(login(owner), foreign.id)('POST', '', { title: 'x' })).status, 403);

    assert.equal((await me('DELETE', `/${memo.id}`)).status, 409, 'a memo with text goes to the trash first');
    assert.ok((await me('PATCH', `/${memo.id}`, { state: 'trash' })).body.trashed_at);
    assert.deepEqual([await names(''), await names('state=trash')], [[plain.id], [memo.id]]);
    assert.equal((await me('PATCH', `/${memo.id}`, { state: 'active' })).body.trashed_at, null);
    await me('PATCH', `/${memo.id}`, { state: 'trash' });
    assert.deepEqual((await me('DELETE', '/trash')).body, { deleted: 1 });
    const empty = (await me('POST', '', {})).body;
    assert.equal((await me('DELETE', `/${empty.id}`)).status, 200, 'one that was left empty goes at once');
    await me('PATCH', `/${plain.id}`, { state: 'trash' });
    await me('DELETE', '/trash');
  });

  test('a file arrives in parts, is read in ranges, and goes away when no text names it any more', async () => {
    const token = login(owner);
    const me = as(token);
    const memo = (await me('POST', '', { title: 'files' })).body;
    const bytes = randomBytes(PART * 2 + 12345);
    const file = await put(me, memo.id, bytes, { name: '아이 [1].mp4', width: 1920, height: 1080, duration: 12 });
    assert.equal((await me('GET', `/${memo.id}`)).body.files.length, 0, 'only files the text names belong to the memo');
    const shown = (await me('PATCH', `/${memo.id}`, { revision: 1, body: `보기\n${row(file.id)}` })).body;
    assert.deepEqual(shown.files.map(item => [item.id, item.name, item.size, item.width, item.duration, item.has_thumb]), [[file.id, '아이 [1].mp4', bytes.length, 1920, 12, false]]);

    // Media tags sign in with the cookie.
    const cookie = { Authorization: '', Cookie: `awb_login=${token}` };
    const whole = await me('GET', `/files/${file.id}/raw`, undefined, cookie);
    assert.ok(whole.body.equals(bytes));
    assert.match(whole.headers.get('content-disposition'), /^inline; filename="__ \[1\]\.mp4"/);
    for (const [range, start, end] of [[`bytes=${PART - 5}-${PART + 4}`, PART - 5, PART + 5], ['bytes=-10', bytes.length - 10, bytes.length], [`bytes=${PART * 2}-`, PART * 2, bytes.length]]) {
      const part = await me('GET', `/files/${file.id}/raw`, undefined, { Range: range });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), `bytes ${start}-${end - 1}/${bytes.length}`);
      assert.ok(part.body.equals(bytes.subarray(start, end)), range);
    }
    assert.equal((await me('GET', `/files/${file.id}/raw`, undefined, { Range: `bytes=${bytes.length}-` })).status, 416);
    assert.equal((await me('GET', `/files/${file.id}/raw`, undefined, { 'If-None-Match': whole.headers.get('etag') })).status, 304);
    assert.equal((await fetch(`${base}/api/memos/files/${file.id}/raw`)).status, 401);
    assert.equal((await as(login(other), foreign.id)('GET', `/files/${file.id}/raw`)).status, 404);

    assert.equal((await me('GET', `/files/${file.id}/thumb`)).status, 404);
    assert.equal((await me('POST', `/files/${file.id}/thumb`, { jpeg: Buffer.from('<svg>').toString('base64') })).status, 400);
    assert.equal((await me('POST', `/files/${file.id}/thumb`, { jpeg: JPEG.toString('base64') })).status, 201);
    assert.ok((await me('GET', `/files/${file.id}/thumb`)).body.equals(JPEG));

    const page = await put(me, memo.id, Buffer.from('<script>'), { name: 'a.html', mime: 'text/html' });
    assert.match((await me('GET', `/files/${page.id}/raw`)).headers.get('content-disposition'), /^attachment/, 'our own address never opens a page somebody attached');
    assert.equal((await me('PUT', `/files/${page.id}/chunks/0`, Buffer.from('longer than announced'))).status, 400);
    assert.equal((await me('POST', `/${memo.id}/files`, { name: 'big', mime: 'video/mp4', size: 201 * 1024 * 1024 })).status, 413);

    // A day after the last text that names it. Naming it again in between keeps it.
    const service = app.get(MemoService);
    const later = hours => Date.now() + hours * 3_600_000;
    await me('PATCH', `/${memo.id}`, { revision: 2, body: '' });
    await service.sweep(later(23));
    await me('PATCH', `/${memo.id}`, { revision: 3, body: row(file.id) });
    await service.sweep(later(25));
    assert.deepEqual((await ds.getRepository('MemoFile').findBy({ memo_id: memo.id })).map(item => item.id), [file.id], 'the page was never named');
    await me('PATCH', `/${memo.id}`, { state: 'trash' });
    await service.sweep(later(29 * 24));
    assert.equal((await me('GET', '?state=trash')).body.memos.length, 1);
    await service.sweep(later(31 * 24));
    for (const table of ['Memo', 'MemoFile', 'MemoFileChunk']) assert.equal(await ds.getRepository(table).count(), 0, table);
  });

  test('a locked memo needs the second password on the screen, and its text and files are stored encrypted', async () => {
    const token = login(owner);
    const me = as(token);
    const memo = (await me('POST', '', { title: '은행', body: '계좌 비밀 1234', labels: ['돈'] })).body;
    const bytes = randomBytes(PART + 7);
    const file = await put(me, memo.id, bytes, { name: '통장.png', mime: 'image/png' });
    await me('POST', `/files/${file.id}/thumb`, { jpeg: JPEG.toString('base64') });
    await me('PATCH', `/${memo.id}`, { body: `계좌 비밀 1234\n${row(file.id, '통장.png')}`, revision: 1 });
    assert.deepEqual((await me('PATCH', `/${memo.id}`, { locked: true })).body, { error: 'memo_password_missing' });
    assert.equal((await me('POST', '/lock/password', { password: '123' })).status, 400);
    const set = (await me('POST', '/lock/password', { password: '2580' })).body;
    assert.ok(set.ok && set.lock.set && set.lock.open_until);
    assert.equal((await me('PATCH', `/${memo.id}`, { locked: true })).body.body, `계좌 비밀 1234\n${row(file.id, '통장.png')}`);

    const stored = async () => ({
      memo: await ds.getRepository('Memo').findOneBy({ id: memo.id }),
      file: await ds.getRepository('MemoFile').findOneBy({ id: file.id }),
      chunks: await ds.getRepository('MemoFileChunk').findBy({ file_id: file.id }),
    });
    await app.get(MemoService).sweep();
    let now = await stored();
    assert.ok(now.memo.body === '' && now.memo.encrypted_body.startsWith('enc:'));
    assert.ok(now.file.thumb.startsWith('encb:') && now.chunks.length === 2 && now.chunks.every(chunk => chunk.sealed && chunk.data.startsWith('encb:')));

    // On the list only its title, colour and labels, even while it is open; and the search does not give its text away.
    const hidden = (await me('GET', '')).body.memos[0];
    assert.deepEqual([hidden.title, hidden.labels, hidden.excerpt, hidden.files, hidden.checks], ['은행', ['돈'], '', [], { done: 0, total: 0 }]);
    assert.equal((await me('GET', `?q=${encodeURIComponent('비밀')}`)).body.memos.length, 0);
    assert.equal((await me('GET', `?q=${encodeURIComponent('은행')}`)).body.memos.length, 1);
    const opened = await me('GET', `/files/${file.id}/raw`);
    assert.ok(opened.body.equals(bytes));
    assert.match(opened.headers.get('cache-control'), /no-store/);

    // Another screen of the same person has to type it too; this one closes on request.
    const elsewhere = as(login(owner));
    await me('POST', '/lock/close');
    for (const call of [me, elsewhere]) {
      for (const [method, address, body] of [['GET', `/${memo.id}`], ['PATCH', `/${memo.id}`, { locked: false }], ['PATCH', `/${memo.id}`, { state: 'trash' }], ['DELETE', `/${memo.id}`],
        ['GET', `/files/${file.id}/raw`], ['GET', `/files/${file.id}/thumb`], ['POST', `/${memo.id}/files`, { name: 'a', mime: 'a/b', size: 1 }]]) {
        assert.equal((await call(method, address, body)).status, 423, `${method} ${address}`);
      }
    }
    assert.equal((await elsewhere('POST', '/lock/open', { password: '2580' })).body.ok, true);
    assert.equal((await elsewhere('GET', `/${memo.id}`)).status, 200);
    assert.equal((await me('GET', `/${memo.id}`)).status, 423);

    // Wrong tries: five are free, then the right one has to wait as well.
    const tries = [];
    for (let i = 0; i < 5; i++) tries.push((await me('POST', '/lock/open', { password: `000${i}` })).body);
    assert.deepEqual(tries.map(answer => [answer.ok, !!answer.lock.retry_at]), [[false, false], [false, false], [false, false], [false, false], [false, true]]);
    assert.equal((await me('POST', '/lock/open', { password: '2580' })).body.ok, false);
    await ds.getRepository('MemoLock').update({ user_id: owner.id }, { retry_at: new Date(Date.now() - 1000).toISOString() });
    assert.equal((await me('POST', '/lock/open', { password: '2580' })).body.ok, true);

    // A new password: with the old one, or right after signing in by hand. A phone that signs in by itself proves nothing.
    const phone = as(login(owner, false));
    assert.equal((await phone('GET', '/lock')).body.can_reset, false);
    assert.equal((await phone('POST', '/lock/password', { password: '9999' })).body.ok, false);
    assert.equal((await phone('POST', '/lock/password', { password: '9999', current: '2580' })).body.ok, true);
    assert.equal((await elsewhere('GET', `/${memo.id}`)).status, 423, 'what was open with the old password is closed');
    assert.equal((await elsewhere('POST', '/lock/password', { password: '2580' })).body.ok, true, 'just signed in');

    // Taking the lock off brings everything back as plain text.
    assert.equal((await elsewhere('PATCH', `/${memo.id}`, { locked: false })).body.locked, false);
    await app.get(MemoService).sweep();
    now = await stored();
    assert.ok(now.memo.body.startsWith('계좌 비밀') && now.memo.encrypted_body === '');
    assert.ok(now.chunks.every(chunk => !chunk.sealed) && Buffer.concat(now.chunks.sort((a, b) => a.seq - b.seq).map(chunk => Buffer.from(chunk.data, 'base64'))).equals(bytes));
    assert.ok(Buffer.from(now.file.thumb, 'base64').equals(JPEG));
    await elsewhere('PATCH', `/${memo.id}`, { state: 'trash' });
    await elsewhere('DELETE', '/trash');
  });

  test('agents read and write memos without the second password', async () => {
    const me = as(login(owner));
    const [full, read, stranger] = [await mcp(host, account.id), await mcp(host, account.id, 'read'), await mcp(foreignHost, foreign.id)];
    const made = await tool(full, 'save_memo', { title: 'wifi', body: '- [ ] 공유기\n- [ ] 케이블', labels: ['집'] });
    assert.equal(made.link, `${base}/memo/${made.id}`);
    const listed = (await me('GET', '')).body.memos[0];
    assert.deepEqual([listed.id, listed.excerpt], [made.id, '- [ ] 공유기\n- [ ] 케이블']);
    assert.match(listed.edited_by, /^desk/, 'the owner sees which agent wrote it');

    const ticked = await tool(full, 'save_memo', { memo_id: made.id, replace: { old_text: '- [ ] 공유기', new_text: '- [x] 공유기 $&' } });
    assert.equal(ticked.body, '- [x] 공유기 $&\n- [ ] 케이블');
    assert.equal((await tool(full, 'save_memo', { memo_id: made.id, append: '비번 hunter2' })).body, '- [x] 공유기 $&\n- [ ] 케이블\n비번 hunter2');
    for (const [args, expected] of [
      [{ replace: { old_text: '- [', new_text: '' } }, /memo_changed/], [{ body: 'x' }, /revision/], [{ body: 'x', revision: 1 }, /memo_changed/],
      [{ append: 'a', body: 'b', revision: 3 }, /only one/], [{ locked: true }, /memo_password_missing|locked/],
    ]) {
      if (args.locked) await ds.getRepository('MemoLock').delete({ user_id: owner.id });
      const refused = await full.callTool('save_memo', { memo_id: made.id, ...args });
      assert.ok(refused.isError, JSON.stringify(args));
      assert.match(JSON.stringify(refused), expected);
    }

    await me('POST', '/lock/password', { password: '2580' });
    await tool(full, 'save_memo', { memo_id: made.id, locked: true });
    await me('POST', '/lock/close');
    assert.equal((await me('GET', `/${made.id}`)).status, 423);
    assert.match((await tool(read, 'get_memo', { memo_id: made.id })).body, /hunter2/);
    assert.deepEqual((await tool(read, 'list_memos', { q: 'HUNTER2 집' })).memos.map(memo => [memo.id, memo.locked]), [[made.id, true]]);
    assert.equal((await tool(read, 'list_memos', { q: 'hunter3' })).memos.length, 0);
    assert.ok((await full.callTool('save_memo', { memo_id: made.id, locked: false })).isError, 'only the user takes a lock off');

    // Files of an agent's computer travel beside MCP, with a ticket for one file.
    const folder = await mkdtemp(path.join(os.tmpdir(), 'awb-memo-'));
    try {
      const picture = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(500)]);
      await writeFile(path.join(folder, 'in.png'), picture);
      const curl = async (command, name) => {
        const words = command.replace('<path>', path.join(folder, name)).match(/'[^']*'|\S+/g).map(word => word.replace(/^'|'$/g, ''));
        return (await promisify(execFile)(words[0], words.slice(1))).stdout;
      };
      const { upload } = await tool(full, 'add_memo_file', { memo_id: made.id, name: '사진.png' });
      assert.ok(!new URL(upload.command.match(/'(http[^']+)'/)[1]).search, 'no ticket in an address');
      const stored = JSON.parse(await curl(upload.command, 'in.png'));
      await assert.rejects(curl(upload.command, 'in.png'), /401/, 'once');
      const memo = await tool(read, 'get_memo', { memo_id: made.id });
      assert.equal(memo.body.split('\n').at(-1), `![사진.png](memo-file:${stored.id})`);
      assert.deepEqual(memo.files.map(file => [file.id, file.mime, file.size]), [[stored.id, 'image/png', picture.length]]);
      const { content } = (await read._post({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'get_memo_file', arguments: { file_id: stored.id } } })).data.result;
      assert.deepEqual([content[1].type, content[1].mimeType, content[1].data], ['image', 'image/png', picture.toString('base64')]);
      await curl(JSON.parse(content[0].text).download.command, 'out.png');
      assert.ok((await readFile(path.join(folder, 'out.png'))).equals(picture));
      const note = await tool(full, 'add_memo_file', { memo_id: made.id, name: 'a.txt', data: Buffer.from('hello').toString('base64') });
      assert.equal(note.file.mime, 'text/plain');
    } finally { await rm(folder, { recursive: true, force: true }); }

    for (const [name, args] of [['get_memo', { memo_id: made.id }], ['save_memo', { memo_id: made.id, append: 'x' }], ['delete_memo', { memo_id: made.id }], ['add_memo_file', { memo_id: made.id, name: 'x' }]]) {
      assert.match(JSON.stringify(await stranger.callTool(name, args)), /memo_not_found/, name);
    }
    assert.deepEqual((await tool(stranger, 'list_memos', {})).memos, []);
    assert.ok((await read.callTool('save_memo', { title: 'x' })).isError, 'a read key does not write');
    assert.ok((await full.callTool('delete_memo', { memo_id: made.id, permanently: true })).isError);
    await tool(full, 'delete_memo', { memo_id: made.id });
    await tool(full, 'delete_memo', { memo_id: made.id, permanently: true });
    assert.equal(await ds.getRepository('MemoFileChunk').count(), 0);
    const preview = mcpRequestPreview({ method: 'tools/call', params: { name: 'save_memo', arguments: { body: 'hunter2' } } });
    assert.ok(!preview.includes('hunter2'));
  });

  test('a locked memo survives a move to a server with another key', () => {
    const memo = decryptRowForExport('Memo', reencryptRowForImport('Memo', { id: '1', body: '', encrypted_body: 'secret' }));
    assert.equal(memo.encrypted_body, 'secret');
    const plain = Buffer.from('bytes').toString('base64');
    assert.deepEqual(decryptRowForExport('MemoFileChunk', { data: plain, sealed: false }), { data: plain, sealed: false });
  });
});
