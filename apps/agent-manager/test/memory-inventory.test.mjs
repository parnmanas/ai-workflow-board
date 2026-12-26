// AWB 메모리의 호스트 쪽 — docs/memory.md "동기화" · "비밀값".
//
//   1. inventory 는 서버가 준 폴더의 auto memory 디렉터리에 있는 `.md` 를 낸다. 링크된 세션 홈은 같은
//      디렉터리이므로 한 번만 나오고, 아직 메모리가 없는 폴더는 `exists: false` 와 만들 자리를 낸다.
//      요청하지 않은 폴더의 메모리는 개수만.
//   2. 비밀값이 든 파일의 내용은 이 장비를 떠나지 않는다 — 종류만 낸다. 서버가 이미 아는 해시의 파일도
//      내용을 다시 싣지 않는다. 읽을 수 없는 파일은 unreadable.
//   3. 그 폴더의 auto memory 는 batch 로 쓸 수 있는 선언된 자리다(프로젝트가 아닌 폴더도). base_hash 가
//      다르면 conflict, 지울 때 백업이 남는다.
//   4. 비밀값 패턴은 서버 사본과 글자까지 같다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { MemoryRunner, memoryHash } = await import('../dist/lib/cli-memory-runner.js');
const { cliModulesWith } = await import('../dist/lib/clis/index.js');
const { secretKinds } = await import('../dist/lib/memory-secrets.js');

const UUID = '11111111-2222-3333-4444-555555555555';
const SECRET = ['pass', 'word: ', 'hunter2-Zq9!'].join('');
const key = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-');

async function fixture(t) {
  // realpath — Windows 러너의 tmpdir 은 8.3 단축명이다.
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'awb-inv-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claudeHome = join(root, 'claude-home');
  const sessionHomes = join(root, 'session-homes');
  const project = join(root, 'repo');
  const ops = join(root, 'ops');
  const other = join(root, 'elsewhere');
  const memory = (dir) => join(claudeHome, 'projects', key(dir), 'memory');
  await mkdir(memory(project), { recursive: true });
  await mkdir(memory(other), { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(ops, { recursive: true });
  await writeFile(join(memory(project), 'MEMORY.md'), '- [Fact](fact.md) — a fact\n');
  await writeFile(join(memory(project), 'fact.md'), '---\nname: fact\ndescription: a fact\n---\n\nA plain fact.\n');
  await writeFile(join(memory(project), 'db-login.md'), `---\nname: db-login\n---\n\nThe ${SECRET}\n`);
  await writeFile(join(memory(project), 'blob.md'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]));
  await writeFile(join(memory(project), 'notes.txt'), 'not markdown');
  await writeFile(join(memory(other), 'unrelated.md'), 'something else\n');
  // 요청하지 않은 폴더는 세션 기록의 cwd 로만 알 수 있다.
  await writeFile(join(claudeHome, 'projects', key(other), 's.jsonl'), `${JSON.stringify({ cwd: other })}\n`);
  await mkdir(join(sessionHomes, 'claude', UUID), { recursive: true });
  await symlink(join(claudeHome, 'projects'), join(sessionHomes, 'claude', UUID, 'projects'), 'dir');

  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeHome };
  const modules = cliModulesWith('memory').filter((m) => m.id === 'claude').map((m) => ({ id: m.id, label: m.label, memory: m.memory }));
  const runner = new MemoryRunner({ url: 'http://awb.invalid', apiKey: 'k' }, {
    getManagerId: () => 'mgr', env, sessionHomesDir: sessionHomes, backupDir: join(root, 'backups'), userHome: root, modules,
    respond: () => {},
  });
  return { root, project, ops, other, memory, runner };
}

test('inventory: files of the requested folders, secrets withheld, known files elided', async (t) => {
  const fx = await fixture(t);
  const out = await fx.runner.run({ manager_id: 'mgr', op: 'inventory', project_dirs: [fx.project, fx.ops, 'relative/path'] });
  assert.equal(out.platform, process.platform);
  assert.deepEqual(out.folders.map((f) => f.folder), [fx.project, fx.ops], 'one entry per requested folder — the linked session home is the same directory');

  const repo = out.folders[0];
  assert.equal(repo.cli, 'claude');
  assert.equal(repo.memory_dir, fx.memory(fx.project));
  assert.equal(repo.exists, true);
  assert.deepEqual(repo.files.map((f) => f.name), ['MEMORY.md', 'blob.md', 'db-login.md', 'fact.md'], 'only .md, sorted');
  const fact = repo.files.find((f) => f.name === 'fact.md');
  assert.equal(fact.content, '---\nname: fact\ndescription: a fact\n---\n\nA plain fact.\n');
  assert.equal(fact.hash, memoryHash(await readFile(fact.path)));
  assert.deepEqual(fact.secrets, []);
  const secret = repo.files.find((f) => f.name === 'db-login.md');
  assert.equal(secret.content, null, 'a file with a secret never leaves the host');
  assert.deepEqual(secret.secrets, ['password']);
  assert.ok(secret.hash && secret.path.endsWith('db-login.md'), 'only where it is');
  assert.ok(!JSON.stringify(out).includes('hunter2'));
  const blob = repo.files.find((f) => f.name === 'blob.md');
  assert.equal(blob.unreadable, true);
  assert.equal(blob.content, null);

  const ops = out.folders[1];
  assert.equal(ops.exists, false);
  assert.equal(ops.memory_dir, fx.memory(fx.ops), 'where the memory would be created');
  assert.deepEqual(ops.files, []);
  assert.deepEqual(out.other_dirs, [{ cli: 'claude', memory_dir: fx.memory(fx.other), folder: fx.other, files: 1 }]);

  // 서버가 이미 아는 파일은 내용을 다시 싣지 않는다.
  const again = await fx.runner.run({ manager_id: 'mgr', op: 'inventory', project_dirs: [fx.project], known: { [fact.path]: fact.hash, [secret.path]: 'stale' } });
  const elided = again.folders[0].files.find((f) => f.name === 'fact.md');
  assert.equal(elided.unchanged, true);
  assert.equal(elided.content, null);
  assert.equal(again.folders[0].files.find((f) => f.name === 'MEMORY.md').content, '- [Fact](fact.md) — a fact\n');
  await writeFile(fact.path, 'changed\n');
  const changed = (await fx.runner.run({ manager_id: 'mgr', op: 'inventory', project_dirs: [fx.project], known: { [fact.path]: fact.hash } })).folders[0].files.find((f) => f.name === 'fact.md');
  assert.equal(changed.unchanged, false);
  assert.equal(changed.content, 'changed\n');

  // 지난번 fingerprint 를 보내면 바뀌었는지만 답한다 — 파일 목록은 오가지 않는다.
  const ask = (fingerprint) => fx.runner.run({ manager_id: 'mgr', op: 'inventory', project_dirs: [fx.project], ...(fingerprint ? { fingerprint } : {}) });
  const { fingerprint } = await ask();
  assert.deepEqual(await ask(fingerprint), { platform: process.platform, fingerprint, unchanged: true, folders: [], other_dirs: [] });
  await writeFile(join(fx.memory(fx.project), 'new.md'), 'new\n');
  assert.equal((await ask(fingerprint)).unchanged, false);
});

test('the auto memory of a requested folder is writable through batch, guarded by base_hash', async (t) => {
  const fx = await fixture(t);
  const target = join(fx.memory(fx.ops), 'ops-habit.md');
  const dirs = [fx.project, fx.ops];
  const results = await fx.runner.batch([
    { op: 'write', cli: 'claude', path: target, content: 'v1\n', base_hash: null, reason: 'awb_sync', mtime: '2026-11-02T03:04:05.000Z' },
    { op: 'write', cli: 'claude', path: join(fx.memory(fx.project), 'fact.md'), content: 'overwrite\n', base_hash: '0000000000000000', reason: 'awb_sync' },
    { op: 'write', cli: 'claude', path: join(fx.memory(fx.other), 'x.md'), content: 'x\n', base_hash: null, reason: 'awb_sync' },
  ], dirs);
  assert.equal(results[0].ok, true, JSON.stringify(results[0]));
  assert.equal(results[0].file.hash, memoryHash(Buffer.from('v1\n')));
  assert.equal(await readFile(target, 'utf8'), 'v1\n');
  assert.equal((await stat(target)).mtime.toISOString(), '2026-11-02T03:04:05.000Z', 'the copy keeps when the text was written');
  assert.equal(results[1].code, 'conflict', 'a file the CLI changed is not overwritten');
  assert.equal(await readFile(join(fx.memory(fx.project), 'fact.md'), 'utf8'), '---\nname: fact\ndescription: a fact\n---\n\nA plain fact.\n');
  assert.equal(results[2].ok, true, 'an existing auto memory directory is a declared location too');

  const second = await fx.runner.batch([
    { op: 'write', cli: 'claude', path: target, content: 'v2\n', base_hash: null, reason: 'awb_sync' },
    { op: 'delete', cli: 'claude', path: target, base_hash: memoryHash(Buffer.from('v1\n')), reason: 'awb_sync' },
  ], dirs);
  assert.equal(second[0].code, 'conflict', 'base_hash null means the file must not exist yet');
  assert.equal(second[1].ok, true);
  assert.equal(existsSync(target), false);
  const history = await fx.runner.run({ manager_id: 'mgr', op: 'history', cli: 'claude', path: target, project_dirs: dirs });
  assert.ok(history.versions.length >= 1, 'the deleted copy is kept as a backup on the host');
});

/** 실제 메모리에서 놓쳤던 모양들 — 값은 지어낸 것이다. `·` 는 저장소의 비밀값 검사가 이 파일을 값으로 보지 않게 끊은 자리. */
const cut = (text) => text.replaceAll('·', '');
const SECRET_SHAPES = [
  ['test db user u, pass·word `demo_test`', 'password'],
  ['pass·word `demo!123456`', 'password'],
  ['PG·PASS·WORD=ab12cd34 psql', 'password'],
  ['export DB_PASS·WORD="ab12cd34"', 'password'],
  ['비밀·번호는 `orange7`', 'password'],
  ['비밀·번호는 공용 `orange`', 'password'],
  ['user `u1`; pass·word is the shared `lime`, no approval wait', 'password'],
  ['비·번: orange77', 'password'],
  ['**Pass·word:** orange77!', 'password'],
  ['"pass·word": "orange77"', 'password'],
  ['ssh·pass -p orange7 ssh u@h', 'password'],
  ['postgres://demo_test:demo·_test@127.0.0.1:5999/x', 'url_credentials'],
  ['AWB_TO·KEN=abcd1234efgh5678ijkl90', 'api_key'],
  ['use awb·_0123456789abcdef0123456789abcdef01234567', 'awb_api_key'],
  ['bot 123456789:A·Abcdefghijklmnopqrstuvwxyz0123456', 'telegram_bot_token'],
];
const NOT_SECRETS = [
  'password `<your password>`', 'the password is in `~/.config/x`', 'password `DB_PASSWORD`', '비밀번호는 vault 에 있다', '비밀번호 `변경`',
  'the password is stored in `Firebase.FCM`', 'password is the one in the `Credentials` page', '비밀번호는 볼트의 `AWB.FCM` 항목', '비밀번호는 공용 화면에서 `Credentials`',
  'postgres://user:password@localhost/db', 'postgres://user:$PGPASSWORD@localhost/db', 'postgres://user:<pw>@localhost', 'token: see `Credentials`',
  'https://github.com/a/b@v1.2.3', 'max_tokens: 12345678901234567890123', 'password field `#password`', 'sshpass -p "$PW" ssh', 'key awb_9aaa***9999',
  'commit token 0954ada76a8c626073cae8518051cbd8760b4c49',
];

test('secret patterns: values are flagged by kind, and the server copy is identical', async () => {
  const token = ['gh', 'p_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');
  assert.deepEqual(secretKinds(`use ${token} to push`), ['github_token']);
  assert.deepEqual(secretKinds(`${SECRET}\n${token}`), ['github_token', 'password']);
  assert.deepEqual(secretKinds(['비밀번호: ', 'Zx9!kLm2pq'].join('')), ['password']);
  assert.deepEqual(secretKinds(['api_key = ', 'abcd1234efgh5678ijkl9012mnop'].join('')), ['api_key']);
  for (const safe of [
    'password: stored in the vault',
    'The token is in ~/.config/awb/token.json',
    'token: <paste here>',
    'secret: ********',
    'Authorization: Bearer $TOKEN',
    'sha256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ...NOT_SECRETS,
  ]) assert.deepEqual(secretKinds(safe), [], safe);
  for (const [text, kind] of SECRET_SHAPES) assert.deepEqual(secretKinds(cut(text)), [kind], text);

  const here = dirname(fileURLToPath(import.meta.url));
  const block = async (file) => {
    const text = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
    const start = text.indexOf('// <secret-patterns>');
    const end = text.indexOf('// </secret-patterns>');
    assert.ok(start >= 0 && end > start, `${file} has the marked block`);
    return text.slice(start, end);
  };
  assert.equal(
    await block(join(here, '..', 'src', 'lib', 'memory-secrets.ts')),
    await block(join(here, '..', '..', 'server', 'src', 'modules', 'memory', 'memory-secrets.ts')),
    'apps/agent-manager and apps/server must carry the same secret patterns — change both in one commit',
  );
});
