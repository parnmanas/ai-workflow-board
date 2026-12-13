import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentSessionRunner } from '../dist/lib/agent-session-runner.js';
import { FsBrowser } from '../dist/lib/fs-browser.js';
import { recordEvent, drainEvents } from '../dist/lib/event-log-recorder.js';
import { workspaceFiles } from '../dist/lib/session-workspace-files.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'awb-session-file-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cwd = join(root, 'working');
  const outside = join(root, 'other');
  await mkdir(cwd);
  await mkdir(outside);
  await mkdir(join(cwd, '자료'));
  const scope = new FsBrowser({}, { roots: [cwd] });
  const list = (directory = '') => workspaceFiles(cwd, scope, 'workspace_list', { directory });
  const upload = (file_name, bytes, directory = '자료') => workspaceFiles(cwd, scope, 'workspace_upload', {
    directory, file_name, file_base64: bytes.toString('base64'),
  });
  return { cwd, root, outside, scope, list, upload };
}

test('workspace file upload publishes complete bytes once; lists relative regular files and folders', async t => {
  const { cwd, list, upload } = await fixture(t);
  const bytes = Buffer.from([0x50, 0x4b, 0, 0xff]);
  const uploads = await Promise.allSettled([upload('a sample.zip', bytes), upload('a sample.zip', bytes)]);
  assert.equal(uploads.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(uploads.find(r => r.status === 'fulfilled').value, { path: '자료/a sample.zip', size: 4 });
  assert.equal(uploads.find(r => r.status === 'rejected').reason.code, 'file_exists');
  assert.deepEqual(await readFile(join(cwd, '자료', 'a sample.zip')), bytes);
  if (process.platform !== 'win32') assert.equal((await stat(join(cwd, '자료', 'a sample.zip'))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(cwd, '자료')), ['a sample.zip']);
  assert.deepEqual(await list('자료'), { path: '자료', entries: [{ name: 'a sample.zip', type: 'file' }], truncated: false });
  assert.deepEqual(await upload('empty.txt', Buffer.alloc(0), ''), { path: 'empty.txt', size: 0 });
  assert.deepEqual((await list()).entries, [{ name: '자료', type: 'directory' }, { name: 'empty.txt', type: 'file' }]);
  assert.equal((await upload('max.bin', Buffer.alloc(5 * 1024 * 1024))).size, 5 * 1024 * 1024);
});

test('workspace file operations preserve existing files and reject invalid names, bytes and roots', async t => {
  const { root, cwd, scope, list, upload, outside } = await fixture(t);
  await writeFile(join(cwd, '.hidden'), '');
  await mkdir(join(cwd, '.git'));
  assert.deepEqual((await list()).entries, [{ name: '자료', type: 'directory' }]);
  for (const name of ['..', '../a', '/a', 'd:\\a', 'a:b', 'a\0b', '.env', 'CON.txt', 'LPT¹', 'a.']) {
    await assert.rejects(upload(name, Buffer.from('test')), { code: 'invalid_path' });
  }
  for (const directory of ['../other', '.git', root, '자료/', '자료//sub', 'C:/Windows']) {
    await assert.rejects(list(directory), { code: 'invalid_path' });
  }
  await assert.rejects(workspaceFiles(join(cwd, '.git'), scope, 'workspace_list', { directory: '' }), { code: 'path_denied' });
  await assert.rejects(workspaceFiles(cwd, scope, 'workspace_upload', { directory: '', file_name: 'invalid', file_base64: 'YQ!=' }), { code: 'bad_request' });
  await assert.rejects(upload('large', Buffer.alloc(5 * 1024 * 1024 + 1)), { code: 'file_too_large' });
  await assert.rejects(workspaceFiles(cwd, new FsBrowser({}, { roots: [outside] }), 'workspace_list', { directory: '' }), { code: 'path_denied' });
  await assert.rejects(workspaceFiles(cwd, new FsBrowser({}, { roots: [join(outside, 'missing')] }), 'workspace_list', { directory: '' }), { code: 'path_denied' });
  await assert.rejects(list('missing'), { code: 'not_found' });
});

test('directory junctions and symlinks are excluded even if guessed directly', async t => {
  const { cwd, outside, list, upload } = await fixture(t);
  await symlink(outside, join(cwd, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await list()).entries, [{ name: '자료', type: 'directory' }]);
  await assert.rejects(upload('new.txt', Buffer.from('test'), 'shortcut'), { code: 'path_denied' });
  await assert.rejects(upload('shortcut', Buffer.from('test'), ''), { code: 'file_exists' });
  assert.deepEqual(await readdir(outside), []);
});

test('file RPC uses the native session directory and routes only to its owner and host', async t => {
  const { cwd, outside } = await fixture(t);
  let reply;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    reply = JSON.parse(init.body);
    return new Response('{}');
  });
  const runner = new AgentSessionRunner(
    { url: 'http://127.0.0.1', apiKey: 'test', account_id: 'account' },
    { getManagerId: () => 'host', store: { readSessionInfo: async (_cli, id) => ({ session: id === 's' ? { cwd } : null }) } },
  );
  t.after(() => runner.stopAll());
  const query = { op: 'workspace_list', request_id: '1', manager_id: 'host', cli: 'codex', session_id: 's', account_id: 'account', cwd: outside, directory: '' };
  const upload = { ...query, op: 'workspace_upload', file_name: 'fixture.zip', file_base64: Buffer.from('private fixture data').toString('base64') };
  for (const [change, code] of [[{ account_id: 'foreign' }, 'account_access_denied'], [{ manager_id: 'foreign' }, 'account_access_denied'], [{ session_id: 'unknown' }, 'not_found']]) {
    await runner.handle({ ...upload, ...change });
    assert.equal(reply.code, code);
  }
  await runner.handle(upload);
  assert.deepEqual(reply.result, { path: 'fixture.zip', size: 20 });
  await runner.handle(query);
  assert.ok(reply.result.entries.some(e => e.name === 'fixture.zip'));
  assert.deepEqual(await readdir(outside), []);
  const media = { ...query, op: 'report_media', report_path: 'report.html', image_path: 'sample.png' };
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await writeFile(join(cwd, media.report_path), '<img src="sample.png">');
  await writeFile(join(cwd, media.image_path), png);
  await runner.handle({ ...media, account_id: 'foreign' });
  assert.equal(reply.code, 'account_access_denied');
  await runner.handle(media);
  assert.equal(reply.result.base64, png.toString('base64'));
  recordEvent('agent_session_request', JSON.stringify({ payload: media }));
  recordEvent('agent_session_request', JSON.stringify({ payload: upload }));
  recordEvent('agent_session_request', JSON.stringify(query));
  assert.deepEqual(drainEvents(), []);
});
