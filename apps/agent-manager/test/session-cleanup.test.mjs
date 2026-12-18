import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, utimes, readFile, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, win32 } from 'node:path';
import { AgentSessionStore } from '../dist/lib/agent-session-store.js';
import { SessionCleanup } from '../dist/lib/session-cleanup.js';
import { validSessionPath } from '../dist/lib/session-cleanup-scan.js';

const day = 86400000;
const setup = async t => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-test-'));
  // Windows keeps the SQLite file locked until the fixture connection closes.
  let db;
  t.after(async () => {
    db?.close();
    await rm(root, { recursive: true, force: true });
  });
  const manager = join(root, 'manager');
  const store = new AgentSessionStore({ indexPath: join(manager, 'index.json'), codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') });
  const databases = { opencode: join(root, 'opencode.db'), hermes: join(root, 'state.db') };
  const openDatabase = async cli => {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(databases[cli]);
    return db;
  };
  const busy = new Set();
  const now = Date.now();
  const file = async (path, data, age = 12) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
    await utimes(path, new Date(now - 50 * day), new Date(now - age * day));
    return path;
  };
  const session = async (id, age, cli = 'claude') => cli === 'claude'
    ? file(join(store.claudeHome, 'projects', '-work', id + '.jsonl'), JSON.stringify({ type: 'user', cwd: root, message: { content: 'Hello' } }) + '\n', age)
    : file(join(store.codexHome, 'sessions','2026','01','02','rollout-2026-01-02T12-12-12-' + id + '.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }) + '\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Hello' } }) + '\n', age);
  let clock = now;
  const job = new SessionCleanup({ manager, store, databases }, (_, id) => busy.has(id), () => clock, async () => new Set());
  const run = (action, options = {}, days = 0) => {
    clock = now + days * day;
    return job.execute('test/account', { action, days: 10, trash_days: 7, enabled: true, protected: [], issued_at: clock, ...options });
  };
  return { run, session, busy, root, store, openDatabase, manager, file, now };
};

test('only idle sessions beyond retention are moved, and only the transcript and image cache', async t => {
  const { run, session, busy, store, manager, file, now } = await setup(t);
  const id = randomUUID(), recent = randomUUID(), active = randomUUID(), touched = randomUUID();
  const old = await session(id, 11);
  const codex = await session(randomUUID(), 12, 'codex');
  const indexed = [id, touched].map(session_id => ({ cli: 'claude', session_id, cwd: '/work', title: session_id,
    created_at: '2020-01-01', updated_at: new Date(now - (session_id === id ? 11 : 1) * day).toISOString() }));
  await file(store.indexPath, JSON.stringify({ sessions: indexed }));
  const keep = [await session(recent, 9), await session(active, 30), await session(touched, 20)];
  busy.add(active);
  const guards = [];
  for (const reason of ['operator','pending','pinned','work','owner']) {
    const session_id = randomUUID();
    guards.push({ cli: 'claude', reason, session_id });
    keep.push(await session(session_id, 40));
  }
  const shared = join(manager, 'session-homes', 'claude', randomUUID());
  for (const path of [join(shared,'projects','-work','memory','MEMORY.md'), join(shared,'.credentials.json'), join(shared,'skills','a','SKILL.md'),
    join(store.claudeHome,'projects','-work','memory',id + '.jsonl'), join(store.codexHome,'auth.json'), join(manager,'session-workspaces',id,'repo','.git','HEAD')]) {
    keep.push(await file(path, 'keep'));
  }
  const image = await file(join(manager,'session-images','claude',id,'a'.repeat(32)), 'image');
  const opts = { protected: guards };
  const preview = await run('preview', opts);
  assert.equal(preview.count, 2);
  assert.deepEqual(preview.skipped, { running: 1, operator: 1, pinned: 1, pending: 1, work: 1, owner: 1, recent: 2 });
  const content = await readFile(old);
  assert.equal((await readdir(manager)).includes('session-trash'), false);
  const result = await run('run', opts);
  assert.equal(result.size_bytes, preview.size_bytes);
  for (const path of [image, old, codex]) await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.ok(!(await store.listSessions('claude')).some(r => r.session_id === id));
  const trash = await run('trash', opts);
  assert.equal(trash.items.length, 2);
  await run('restore', { trash_id: trash.items.find(r => r.session_id === id).trash_id });
  assert.deepEqual(await readFile(old), content);
  assert.equal(await readFile(image,'utf8'), 'image');
  assert.equal((await run('preview', opts)).count, 0);
  assert.equal((await run('run', opts, 6)).purged, 0);
  assert.equal((await run('run', opts, 7)).purged, 1);
  for (const path of keep.slice(3)) await readFile(path);
});

test('scheduling, zero days, first-run grace, restored name collisions and protected trash', async t => {
  const { run, session } = await setup(t);
  const id = randomUUID();
  await session(id, 11);
  const zero = { trash_days: 0 };
  await run('scheduled', { enabled: false });
  assert.equal((await run('scheduled', zero)).purged, 0);
  const { items } = await run('trash');
  assert.equal(items.length, 1);
  await session(randomUUID(), 13);
  assert.equal((await run('scheduled', zero)).last.count, 1);
  assert.equal((await run('run', zero)).purged, 1);
  assert.equal((await run('run', { protected: [{ cli: 'claude', session_id: id, reason: 'operator' }] }, 8)).purged, 0);
  const newer = await session(id, 1);
  await assert.rejects(run('restore', { trash_id: items[0].trash_id }), /conflict/);
  await readFile(newer);
  for (const days of [0, 366, 1.5]) await assert.rejects(run('run', { days }));
});

test('Windows paths, traversal, symlinks and malformed indices', async t => {
  const { run, session, store, file } = await setup(t);
  const id = randomUUID();
  const path = win32.join('C:\\Users\\Test User\\.claude', 'projects', 'C--repo', id + '.jsonl');
  assert.equal(validSessionPath('claude', id, path.split('\\').slice(-3)), true);
  for (const unsafe of ['..','memory','D:','folder\\..','folder/..','C:\\repo','name.']) {
    assert.equal(validSessionPath('claude', id, ['projects', unsafe, id + '.jsonl']), false);
  }
  const target = await session(id, 1);
  await symlink(dirname(target), join(store.claudeHome,'projects','link'), 'junction');
  assert.equal((await run('run')).count, 0);
  await file(store.indexPath, '{invalid');
  await assert.rejects(run('run'));
  await readFile(target);
});

test('OpenCode archives in place, restores, purges only owned rows and leaves shared settings alone', async t => {
  const { openDatabase, run, now } = await setup(t);
  const db = await openDatabase('opencode');
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, title TEXT, time_archived INTEGER, time_updated INTEGER, parent_id TEXT, time_compacting INTEGER, share_url TEXT);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id) ON DELETE CASCADE, time_updated INTEGER, data TEXT);
    CREATE TABLE part(message_id TEXT REFERENCES message(id) ON DELETE CASCADE, session_id TEXT, time_updated INTEGER, data TEXT);
    CREATE TABLE session_share(session_id TEXT);
    CREATE TABLE session_input(session_id TEXT, promoted_seq INTEGER);
    CREATE TABLE credential(id TEXT);
    INSERT INTO credential VALUES('keep');
    INSERT INTO session VALUES('ses_old','old',null,${now - day*20},null,null,null),('ses_recent','recent',null,${now},null,null,null);
    INSERT INTO message VALUES('a','ses_old',1,'data');`);
  assert.equal((await run('preview')).size_bytes, 4);
  assert.equal((await run('run')).count, 1);
  assert.ok(db.prepare("SELECT time_archived FROM session WHERE id='ses_old'").get().time_archived);
  await run('restore', { trash_id: (await run('trash')).items[0].trash_id });
  assert.equal(db.prepare("SELECT time_archived FROM session WHERE id='ses_old'").get().time_archived, null);
  assert.equal((await run('run', { trash_days: 0 }, 11)).purged, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0);
  assert.equal(db.prepare('SELECT id FROM credential').get().id,'keep');
});

test('Hermes handles indexed ACP sessions only, preserving native pins, subagents and other profiles', async t => {
  const { openDatabase, run, now, file, store } = await setup(t);
  const db = await openDatabase('hermes');
  const timestamp = (now - day * 15) / 1000;
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, source TEXT, archived INTEGER, pinned INTEGER,
    ended_at REAL, parent_session_id TEXT, handoff_state TEXT);
    CREATE TABLE messages(session_id TEXT REFERENCES sessions(id), timestamp REAL, content TEXT, tool_calls TEXT);
    CREATE TABLE compression_locks(session_id TEXT);
    CREATE TABLE async_delegations(parent_session_id TEXT, origin_session_id TEXT, origin_ui_session_id TEXT);
    INSERT INTO sessions VALUES ('acp1','hello','acp',0,0,null,null,null), ('acp2','pinned','acp',0,1,${timestamp},null,null),
      ('child','chat','subagent',0,0,${timestamp},null,null), ('external','elsewhere','acp',0,0,${timestamp},null,null);
    INSERT INTO messages VALUES('acp1',${timestamp},'hello',null);`);
  await file(store.indexPath, JSON.stringify({ sessions: ['acp1','acp2'].map(session_id => ({
    cli: 'hermes', session_id, updated_at: new Date(timestamp * 1000).toISOString(),
  })) }));
  assert.equal((await run('run')).count, 1);
  assert.equal(db.prepare("SELECT archived FROM sessions WHERE id='acp1'").get().archived, 1);
  assert.equal((await run('run', {}, 8)).purged, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 3);
});

test('Codex cleanup follows a replaced empty thread, including pin, trash and restore', async t => {
  const { run, session, file, store, now } = await setup(t);
  const id = randomUUID(), native = randomUUID();
  const path = await session(native, 15, 'codex');
  const sessionRow = { cli: 'codex', session_id: id, codex_thread_id: native, cwd: '/work', title: 'Login',
    created_at: new Date(now - 16 * day).toISOString(), updated_at: new Date(now - 15 * day).toISOString() };
  await file(store.indexPath, JSON.stringify({ sessions: [sessionRow] }));
  const result = await run('preview', { protected: [{ cli: 'codex', session_id: id, reason: 'pinned' }] });
  assert.equal(result.count, 0);
  assert.equal(result.skipped.pinned, 1);
  assert.equal((await run('run')).count, 1);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  const { items } = await run('trash');
  assert.deepEqual(items.map(i => i.session_id), [id]);
  await run('restore', { trash_id: items[0].trash_id });
  assert.equal(await store.findSessionFile('codex', id), path);
  assert.deepEqual((await store.listSessions('codex')).map(row => row.session_id), [id]);
});
