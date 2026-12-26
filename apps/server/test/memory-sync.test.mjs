// AWB 메모리 ↔ 호스트 auto memory — docs/memory.md.
//
// 가짜 Runtime Host 둘(리눅스 · Windows)이 `inventory` · `batch` RPC 에 메모리 파일시스템으로 답한다.
// 고정하는 것:
//   0. 자동 복사는 켜야 돈다. 끈 동안과 고르지 않은 프로젝트의 폴더에는 요청도 보내지 않는다.
//   1. AWB 항목은 범위에 맞는 폴더로만 복사된다(공용 · 프로젝트 · 호스트 · 등록한 폴더).
//   2. CLI 가 쓴 파일은 사람을 거치지 않고 범위가 정해져 항목이 되고, 원래 파일은 관리 파일로 바뀐다. MEMORY.md 의
//      그 줄은 말까지 AWB 구역으로 옮겨 가고 나머지 줄은 그대로다. 비밀값이 든 파일은 내용이 서버로 오지 않고 위치만
//      남는다.
//   3. CLI 가 사본 · 범위 · 이름 · 색인 줄을 고치면 항목이 따라가고 다른 호스트로 퍼진다. 양쪽이 다르게 바뀌면
//      덮어쓰지 않고 묻는다. 같은 이름의 다른 글은 새로운 쪽을 쓰고 이전 글은 기록에 남는다.
//   4. AWB 에서 지우거나 합치면 그 파일만 사라지고 링크는 이어진다. 호스트에서 고친 사본은 지우지 않고 묻는다.
//      호스트가 지운 사본은 다시 쓰지 않고 묻는다. 바뀐 것은 기록에서 되돌릴 수 있다.
//   5. inventory 를 모르는 매니저에는 아무것도 보내지 않는다(unsupported). 붙어 있지 않으면 붙은 뒤에 따라잡는다.
//   6. 쓰기는 계정 소유자와 소유자의 네이티브 세션만. 읽기 · get_knowledge 는 호스트 범위까지 준다.
//
// 실행: node --test --test-force-exit test/memory-sync.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createProject, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const { MemorySyncService, syncDue } = await import('file://' + path.join(dist, 'modules', 'memory', 'memory-sync.service.js'));
const { secretKinds } = await import('file://' + path.join(dist, 'modules', 'memory', 'memory-secrets.js'));
const { EVENT_TYPES } = await import('file://' + path.join(dist, 'modules', 'events', 'event-registry.js'));
const fmt = await import('file://' + path.join(dist, 'modules', 'memory', 'memory-format.js'));

const hash = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex').slice(0, 16);
const SECRET = ['pass', 'word: ', 'hunter2-Zq9!'].join('');

/** 매니저의 inventory · batch 를 흉내 내는 호스트 하나. */
class FakeHost {
  constructor({ id, key, windows = false }) {
    this.id = id;
    this.key = key;
    this.windows = windows;
    this.sep = windows ? '\\' : '/';
    this.home = windows ? 'C:\\Users\\u\\.claude\\projects' : '/home/u/.claude/projects';
    this.files = new Map();
    this.times = new Map();
    this.log = [];
    /** 비밀값 검사 규칙이 더 오래된 매니저 — 놓치고 내용을 그대로 보낸다. */
    this.blind = false;
    /** 답을 돌려줄 batch 의 수. 그 뒤로는 쓰기는 하지만 답이 닿지 않는다(제한 시간을 넘긴 매니저). */
    this.answers = Infinity;
  }
  dir(folder) { return `${this.home}${this.sep}${folder.replace(/[^a-zA-Z0-9]/g, '-')}${this.sep}memory`; }
  file(folder, name) { return `${this.dir(folder)}${this.sep}${name}`; }
  read(folder, name) { return this.files.get(this.file(folder, name)); }
  write(folder, name, content, at = new Date().toISOString()) { this.files.set(this.file(folder, name), content); this.times.set(this.file(folder, name), at); }
  /** 구역 밖 — CLI 가 쓴 줄. */
  outside(folder) { return (this.read(folder, 'MEMORY.md') || '').split('<!-- awb-memory:end index -->\n').at(-1).trim(); }
  names(folder) {
    const prefix = this.dir(folder) + this.sep;
    return [...this.files.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)).sort();
  }
  answer(req) {
    this.log.push(req);
    if (req.op === 'inventory') {
      const known = req.known || {};
      const fingerprint = hash(JSON.stringify((req.project_dirs || []).map((folder) => this.names(folder).map((name) => [folder, name, hash(this.read(folder, name))]))));
      if (req.fingerprint) return { platform: 'x', fingerprint, unchanged: req.fingerprint === fingerprint, folders: [], other_dirs: [] };
      return {
        platform: this.windows ? 'win32' : 'linux',
        fingerprint,
        other_dirs: [],
        folders: (req.project_dirs || []).map((folder) => ({
          folder, cli: 'claude', home_id: 'operator', memory_dir: this.dir(folder), truncated: false,
          exists: this.names(folder).length > 0,
          files: this.names(folder).map((name) => {
            const p = this.file(folder, name);
            const text = this.files.get(p);
            const secrets = this.blind ? [] : secretKinds(text);
            const unchanged = known[p] === hash(text);
            return { name, path: p, hash: hash(text), size: Buffer.byteLength(text), mtime: this.times.get(p) ?? null, content: secrets.length || unchanged ? null : text, unchanged, secrets, unreadable: false };
          }),
        })),
      };
    }
    if (req.op === 'batch') {
      const answered = this.answers > 0;
      this.answers -= 1;
      const done = {
        results: (req.ops || []).map((op) => {
          const current = this.files.get(op.path);
          const conflict = op.base_hash === null ? current !== undefined : typeof op.base_hash === 'string' && (current === undefined || hash(current) !== op.base_hash);
          if (conflict) return { ok: false, op: op.op, path: op.path, code: 'conflict', error: 'changed on the host' };
          if (op.op === 'write') {
            this.files.set(op.path, op.content);
            this.times.set(op.path, op.mtime ?? new Date().toISOString());
            return { ok: true, op: 'write', path: op.path, file: { path: op.path, hash: hash(op.content) } };
          }
          this.files.delete(op.path);
          return { ok: true, op: 'delete', path: op.path };
        }),
      };
      if (!answered) throw new Error('no answer in time');
      return done;
    }
    throw new Error(`unexpected op ${req.op}`);
  }
}

test('a settled host is looked at every two minutes, an unfinished one every minute', () => {
  // 1분 눈금으로 도는 서버 — 맞추기는 눈금보다 1.5초 늦게 끝난다.
  const seen = (status, minutes) => {
    const at = [];
    let state = { status, attempted_at: new Date(1_500) };
    for (let now = 60_000; now <= minutes * 60_000; now += 60_000) {
      if (!syncDue(state, now)) continue;
      at.push(now / 60_000);
      state = { status, attempted_at: new Date(now + 1_500) };
    }
    return at;
  };
  assert.deepEqual(seen('synced', 6), [2, 4, 6]);
  assert.deepEqual(seen('failed', 3), [1, 2, 3]);
  assert.equal(syncDue(undefined, 0), true);
  assert.equal(syncDue({ status: 'pending', attempted_at: null }, 0), true);
});

test('AWB memory copies to hosts, takes in what CLIs write, and asks before overwriting or discarding', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://127.0.0.1:${port}`;
  const sync = app.get(MemorySyncService);

  const owner = await createUser(app, getDataSourceToken, { name: 'owner', role: 'admin' });
  const stranger = await createUser(app, getDataSourceToken, { name: 'stranger', role: 'admin' });
  const account = await createAccount(app, getDataSourceToken, 'memory-sync');
  await ds.getRepository('Account').update(account.id, { owner_user_id: owner.id });
  const headers = (user) => ({ Authorization: `Bearer ${app.get(AuthService).createSession(user.id)}`, 'X-Account-Id': account.id, 'Content-Type': 'application/json' });
  const api = async (method, url, body, user = owner) => {
    const res = await fetch(`${base}/api/accounts/${account.id}/memory${url}`, { method, headers: headers(user), body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const rolfRow = await createAgent(app, getDataSourceToken, account.id, { name: 'rolf', type: 'manager' });
  const ralfRow = await createAgent(app, getDataSourceToken, account.id, { name: 'ralf', type: 'manager' });
  const oldRow = await createAgent(app, getDataSourceToken, account.id, { name: 'old', type: 'manager' });
  const rolf = new FakeHost({ id: rolfRow.id, key: runtimeHostKeyForAgent(rolfRow.id) });
  const ralf = new FakeHost({ id: ralfRow.id, key: runtimeHostKeyForAgent(ralfRow.id), windows: true });
  const hosts = new Map([[rolf.id, rolf], [ralf.id, ralf]]);
  const AWB = '/repo/awb';
  const AWB_WIN = 'C:\\work\\awb';
  const OPS = '/home/u/ops';
  const project = await createProject(app, getDataSourceToken, account.id, { name: 'awb', hostFolders: [{ hostId: rolf.id, path: AWB }, { hostId: ralf.id, path: AWB_WIN }] });
  // 고정 장치는 이름 뒤에 표시를 붙인다. 이름으로 프로젝트를 알아보는 것도 시험하므로 원래 이름으로 돌려 놓는다.
  await ds.getRepository('Project').update(project.id, { name: 'awb' });

  const heartbeat = async (host, capabilities) => {
    const res = await fetch(`${base}/api/agent/instance-heartbeat`, {
      method: 'POST', headers: { 'X-Agent-Key': host.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instance_id: `inst-${host.id}`, agent_id: host.id, host_id: host.id, mode: 'manager', hostname: `h-${host.id.slice(0, 6)}`, plugin_version: 'test',
        cli: 'claude', cli_adapters: ['claude'], pid: 1, started_at: new Date().toISOString(), platform: host.windows ? 'win32' : 'linux',
        manager_capabilities: capabilities,
      }),
    });
    assert.ok(res.status < 300, await res.text());
  };
  // 가짜 호스트는 SSE 로 실제로 나가는 필드만 받는다 — 등록부가 옮기지 않는 필드는 매니저에 닿지 않는다.
  const wire = EVENT_TYPES.find((e) => e.eventType === 'cli_memory_request');
  const onRequest = (event) => {
    const { payload } = wire.map(event);
    const host = hosts.get(payload.manager_id);
    if (!host || !['inventory', 'batch'].includes(payload.op)) return;
    let body;
    try { body = { ok: true, result: host.answer(payload) }; } catch (err) { body = { ok: false, error: String(err), code: 'manager_error' }; }
    void fetch(`${base}/api/agent/cli-memory/rpc/${payload.request_id}`, {
      method: 'POST', headers: { 'X-Agent-Key': host.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ manager_id: host.id, ...body }),
    });
  };
  activityEvents.on('cli_memory_request', onRequest);
  t.after(() => activityEvents.removeListener('cli_memory_request', onRequest));
  const run = async (host) => {
    const result = await sync.syncHost(account.id, host.id);
    // 받아들인 항목이 있으면 같은 호스트의 다른 폴더에도 써야 한다 — 운영에서는 표시된 호스트를 타이머가 돌린다.
    await sync.pump();
    return result;
  };
  const entryByName = async (name) => ds.getRepository('MemoryEntry').findOneBy({ account_id: account.id, name });

  // ── 0. 쓰기는 소유자만, 비밀값은 받지 않는다 ──
  assert.ok((await api('POST', '/entries', { scope: 'shared', name: 'x', body: 'y' }, stranger)).status >= 403, 'another user cannot write this account\'s memory');
  const refused = await api('POST', '/entries', { scope: 'shared', name: 'db-login', description: 'login', body: `The ${SECRET}` });
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error, 'memory_secret');
  assert.equal((await api('POST', '/entries', { scope: 'project', name: 'no-project', body: 'x' })).status, 400);
  assert.equal((await api('POST', '/entries', { scope: 'shared', name: 'bad name', body: 'x' })).body.error, 'name_invalid');

  const shared = (await api('POST', '/entries', { scope: 'shared', name: 'reply-in-korean', description: 'Answer the user in Korean', type: 'feedback', body: 'Always answer in Korean.' })).body;
  const flow = (await api('POST', '/entries', { scope: 'project', project_id: project.id, name: 'deploy-flow', description: 'CI first, then the poll timer', body: 'Push, wait for CI.' })).body;
  const gpu = (await api('POST', '/entries', { scope: 'host', host_id: rolf.id, name: 'rolf-gpu', description: 'RTX 3060', body: 'Rolf has an RTX 3060.' })).body;
  assert.ok(shared.id && flow.id && gpu.id);
  assert.equal((await api('POST', '/entries', { scope: 'shared', name: 'reply-in-korean', body: 'Always answer in Korean.', description: 'Answer the user in Korean', type: 'feedback' })).body.id, shared.id, 'same scope + name updates, never duplicates');

  // ── 5a. 붙어 있지 않은 호스트는 건너뛴다. inventory 를 모르는 매니저에는 아무것도 보내지 않는다 ──
  assert.equal((await sync.syncHost(account.id, rolf.id)).status, 'offline');
  const old = new FakeHost({ id: oldRow.id, key: runtimeHostKeyForAgent(oldRow.id) });
  const sentToOld = [];
  const watchOld = (payload) => { if (payload.manager_id === old.id) sentToOld.push(payload.op); };
  activityEvents.on('cli_memory_request', watchOld);
  t.after(() => activityEvents.removeListener('cli_memory_request', watchOld));
  await heartbeat(old, ['cli_memory']);
  assert.equal((await sync.syncHost(account.id, oldRow.id)).status, 'unsupported');

  // ── 0b. 켜기 전에는 호스트를 읽지도 쓰지도 않는다 ──
  await heartbeat(rolf, ['cli_memory', 'cli_memory_inventory']);
  await heartbeat(ralf, ['cli_memory', 'cli_memory_inventory']);
  const cliIndex = '# Notes\n\n- [Old note](old-note.md) — written before AWB, see the release list\n- plain line the CLI wrote\n';
  rolf.write(AWB, 'MEMORY.md', cliIndex);
  const oldNoteFile = '---\nname: old-note\ndescription: written before AWB\nmetadata:\n  type: project\n---\n\nAn old note. The log is /home/u/build.log on this machine. See [[deploy-flow]].\n';
  rolf.write(AWB, 'old-note.md', oldNoteFile, '2026-11-01T00:00:00.000Z');
  ralf.write(AWB_WIN, 'deploy-flow.md', 'Ralf used to deploy by hand.\n', '2026-10-01T00:00:00.000Z');
  assert.equal((await run(rolf)).status, 'off');
  assert.equal((await api('GET', '')).body.copying.mode, 'off');
  assert.equal((await api('PUT', '/copying', { mode: 'all' }, stranger)).status >= 403, true);
  assert.equal((await api('PUT', '/copying', { mode: 'projects', project_ids: [] })).status, 400);
  const other = await createProject(app, getDataSourceToken, account.id, { name: 'elsewhere', hostFolders: [{ hostId: rolf.id, path: '/repo/elsewhere' }] });
  await ds.getRepository('Project').update(other.id, { name: 'elsewhere' });
  assert.deepEqual((await api('PUT', '/copying', { mode: 'projects', project_ids: [other.id] })).body, { mode: 'projects', project_ids: [other.id], other_folders: [], paused_hosts: [], paused_folders: [] });
  // 멈춘 호스트는 mode 와 상관없이 읽지도 쓰지도 않는다. 주지 않은 값은 그대로다.
  assert.equal((await api('PUT', '/copying', { paused_hosts: ['nobody'] })).status, 404);
  assert.deepEqual((await api('PUT', '/copying', { paused_hosts: [rolf.id] })).body, { mode: 'projects', project_ids: [other.id], other_folders: [], paused_hosts: [rolf.id], paused_folders: [] });
  assert.equal((await run(rolf)).status, 'paused');
  assert.equal((await api('GET', '')).body.hosts.find((h) => h.host_id === rolf.id).status, 'paused');
  assert.deepEqual(rolf.log, []);
  assert.deepEqual((await api('PUT', '/copying', { paused_hosts: [] })).body.paused_hosts, []);
  await run(rolf);
  assert.deepEqual(rolf.names('/repo/elsewhere'), ['MEMORY.md', 'reply-in-korean.md', 'rolf-gpu.md'], 'only the chosen project');
  assert.deepEqual(rolf.names(AWB), ['MEMORY.md', 'old-note.md'], 'a project that is not chosen is left alone');
  assert.ok(rolf.log.every((r) => r.op !== 'inventory' || !r.project_dirs.includes(AWB)), 'and not even read');
  // 프로젝트가 아닌 폴더는 따로 켠다.
  const misc = (await api('POST', '/folders', { host_id: rolf.id, path: '/home/u/misc', label: 'misc' })).body;
  await run(rolf);
  assert.deepEqual(rolf.names('/home/u/misc'), []);
  assert.deepEqual((await api('GET', '')).body.other_folders, [{ host_id: rolf.id, path: '/home/u/misc', label: 'misc' }]);
  assert.equal((await api('PUT', '/copying', { other_folders: [{ host_id: rolf.id, path: 'misc' }] })).status, 400);
  assert.deepEqual((await api('PUT', '/copying', { other_folders: [{ host_id: rolf.id, path: '/home/u/misc/' }] })).body.other_folders, [{ host_id: rolf.id, path: '/home/u/misc' }]);
  await run(rolf);
  assert.deepEqual(rolf.names('/home/u/misc'), ['MEMORY.md', 'reply-in-korean.md', 'rolf-gpu.md']);
  assert.deepEqual(rolf.names(AWB), ['MEMORY.md', 'old-note.md']);
  assert.ok((await api('DELETE', `/folders/${misc.id}`)).status < 300);
  assert.equal((await api('PUT', '/copying', { mode: 'all' })).body.mode, 'all');

  // ── 1. 복사 — CLI 가 이미 쓰던 색인이 있는 호스트 ──
  const first = await run(rolf);
  assert.equal(first.status, 'synced', JSON.stringify(first));
  assert.deepEqual(rolf.names(AWB), ['MEMORY.md', 'deploy-flow.md', 'old-note.md', 'reply-in-korean.md', 'rolf-gpu.md']);
  const copy = fmt.parseMemoryFile(rolf.read(AWB, 'deploy-flow.md'), 'deploy-flow.md');
  assert.equal(copy.entryId, flow.id);
  assert.equal(copy.scope, 'project');
  assert.equal(copy.body, 'Push, wait for CI.');
  // CLI 가 먼저 써 둔 파일은 항목이 됐고, 원래 파일은 관리 파일로 바뀌었다. 색인의 말은 구역으로 옮겨 갔다.
  const oldNote = await entryByName('old-note');
  assert.deepEqual([oldNote.scope, oldNote.project_id, oldNote.scope_reason], ['project', project.id, 'project_folder']);
  assert.deepEqual([oldNote.source, oldNote.source_host_id, new Date(oldNote.content_at).toISOString()], ['cli', rolf.id, '2026-11-01T00:00:00.000Z']);
  assert.equal(oldNote.hook, 'written before AWB, see the release list');
  assert.equal(oldNote.body, `> Written on ${rolfRow.name} — paths and "this computer" below mean ${rolfRow.name}.\n\nAn old note. The log is /home/u/build.log on this machine. See [[deploy-flow]].`);
  const managed = fmt.parseMemoryFile(rolf.read(AWB, 'old-note.md'), 'old-note.md');
  assert.deepEqual([managed.entryId, managed.body, managed.modified], [oldNote.id, oldNote.body, '2026-11-01T00:00:00.000Z'], 'the original is now the managed copy, dated when it was written');
  const index = rolf.read(AWB, 'MEMORY.md');
  for (const name of ['deploy-flow', 'reply-in-korean', 'rolf-gpu', 'old-note']) assert.equal(index.split(`(${name}.md)`).length, 2, `${name} is listed once`);
  assert.ok(index.includes('- [old-note](old-note.md) — written before AWB, see the release list'));
  assert.equal(rolf.outside(AWB), '# Notes\n\n- plain line the CLI wrote', 'every other line the CLI wrote stays');

  // Windows 호스트: 공용 · 프로젝트만, 호스트 범위는 그 호스트에만. 같은 원래 파일은 묻지 않고 바뀐다.
  // 같은 이름의 더 오래된 다른 글은 쓰지 않고 기록에 남긴다.
  assert.equal((await run(ralf)).status, 'synced');
  assert.deepEqual(ralf.names(AWB_WIN), ['MEMORY.md', 'deploy-flow.md', 'old-note.md', 'reply-in-korean.md']);
  assert.ok(ralf.file(AWB_WIN, 'x.md').startsWith('C:\\Users\\u\\.claude\\projects\\C--work-awb\\memory\\'), 'Windows paths keep their separators');
  assert.ok(ralf.read(AWB_WIN, 'deploy-flow.md').includes('Push, wait for CI.'), 'the newer text is used');
  const versions = async (id) => (await api('GET', `/versions?entry_id=${id}`)).body.versions;
  const older = (await versions(flow.id)).find((v) => v.action === 'older');
  assert.equal(older.source_host_id, ralf.id);
  assert.equal((await api('GET', `/versions/${older.id}`)).body.body, 'Ralf used to deploy by hand.', 'the older text is in the history');
  assert.equal((await api('GET', '')).body.review.issues, 0, 'nobody was asked');

  // 바뀐 것이 없으면 바뀌었는지만 묻고 끝난다.
  await run(rolf);
  const before = rolf.log.length;
  const idle = await run(rolf);
  assert.deepEqual([idle.status, idle.written, idle.deleted, idle.ingested], ['synced', 0, 0, 0]);
  assert.deepEqual(rolf.log.slice(before).map((r) => [r.op, !!r.fingerprint, !!r.known]), [['inventory', true, false]]);
  assert.deepEqual(sentToOld, [], 'a manager that does not know inventory is never asked');

  // ── 2. CLI 가 새로 쓴 파일 ──
  rolf.write(AWB, 'ci-quirk.md', '---\nname: ci-quirk\ndescription: Node 22 on CI\nmetadata:\n  type: project\n---\n\nCI runs Node 22.\n');
  rolf.write(AWB, 'MEMORY.md', `${rolf.read(AWB, 'MEMORY.md')}- [CI quirk](ci-quirk.md) — CI is Node 22, this host 24\n`);
  rolf.write(AWB, 'rolf-disk.md', '---\nname: rolf-disk\ndescription: root disk fills up\nmetadata:\n  type: reference\n  scope: host\n---\n\nCheck df -h / first.\n');
  rolf.write(AWB, 'db-login.md', `---\nname: db-login\ndescription: test db\n---\n\nThe ${SECRET}\n`);
  const secretBytes = rolf.read(AWB, 'db-login.md');
  const taken = await run(rolf);
  assert.equal(taken.ingested, 2, JSON.stringify(taken));
  assert.ok(Object.keys(rolf.log.findLast((r) => r.known).known).length >= 4, 'unchanged files are not sent again');
  const quirk = await entryByName('ci-quirk');
  assert.deepEqual([quirk.scope, quirk.scope_reason, quirk.hook], ['project', 'project_folder', 'CI is Node 22, this host 24']);
  const disk = await entryByName('rolf-disk');
  assert.deepEqual([disk.scope, disk.host_id, disk.scope_reason], ['host', rolf.id, 'marked']);
  assert.equal(fmt.parseMemoryFile(rolf.read(AWB, 'ci-quirk.md'), 'ci-quirk.md').entryId, quirk.id);
  assert.equal(rolf.outside(AWB), '# Notes\n\n- plain line the CLI wrote');
  assert.equal(await entryByName('db-login'), null, 'a file with a secret never becomes an entry');
  assert.equal(rolf.read(AWB, 'db-login.md'), secretBytes, 'and is not touched');
  const stored = (await Promise.all(['MemoryEntry', 'MemoryIssue', 'MemoryVersion', 'MemoryHostState'].map((e) => ds.getRepository(e).find()))).map((rows) => JSON.stringify(rows)).join('');
  assert.ok(!stored.includes('hunter2'), 'the secret value is nowhere in the database');
  const review = (await api('GET', '/review')).body;
  const secretIssue = review.issues.find((i) => i.kind === 'secret');
  assert.equal(secretIssue.path, rolf.file(AWB, 'db-login.md'));
  assert.equal(secretIssue.detail, 'password');
  assert.equal(secretIssue.host_side, null);

  // 매니저가 놓치고 보낸 비밀값은 받자마자 버린다 — 새 파일이든, 사본에 덧붙인 것이든, 색인이든.
  rolf.blind = true;
  const quirkCopy = rolf.read(AWB, 'ci-quirk.md');
  const otherIndex = rolf.read('/repo/elsewhere', 'MEMORY.md');
  rolf.write(AWB, 'db-login.md', `${secretBytes}one more line\n`);
  rolf.write(AWB, 'ci-quirk.md', `${quirkCopy}\nThe ${SECRET}\n`);
  rolf.write('/repo/elsewhere', 'MEMORY.md', `${otherIndex}- the ${SECRET}\n`);
  const missed = await run(rolf);
  assert.deepEqual([missed.status, missed.ingested, missed.deleted], ['synced', 0, 0], JSON.stringify(missed));
  assert.equal(rolf.read(AWB, 'ci-quirk.md'), `${quirkCopy}\nThe ${SECRET}\n`, 'the file stays as the CLI left it');
  assert.equal((await entryByName('ci-quirk')).body, 'CI runs Node 22.');
  assert.deepEqual((await api('GET', '/review')).body.issues.map((i) => [i.kind, i.name, i.detail, i.host_side]).sort(),
    [['secret', 'MEMORY', 'password', null], ['secret', 'ci-quirk', 'password', null], ['secret', 'db-login', 'password', null]]);
  await run(rolf);
  assert.equal(rolf.log.findLast((r) => r.known).known[rolf.file(AWB, 'db-login.md')], hash(rolf.read(AWB, 'db-login.md')), 'its text is not asked for again');
  const after = (await Promise.all(['MemoryEntry', 'MemoryIssue', 'MemoryVersion', 'MemoryHostState'].map((e) => ds.getRepository(e).find()))).map((rows) => JSON.stringify(rows)).join('');
  assert.ok(!after.includes('hunter2'), 'the secret value is nowhere in the database');
  rolf.blind = false;
  rolf.write(AWB, 'db-login.md', secretBytes);
  rolf.write(AWB, 'ci-quirk.md', quirkCopy);
  rolf.write('/repo/elsewhere', 'MEMORY.md', otherIndex);
  await run(rolf);
  assert.deepEqual((await api('GET', '/review')).body.issues.map((i) => i.name), ['db-login']);
  // 다른 호스트로 퍼진다 — 프로젝트 범위만.
  await run(ralf);
  assert.ok(ralf.names(AWB_WIN).includes('ci-quirk.md'));
  assert.ok(ralf.read(AWB_WIN, 'MEMORY.md').includes('- [ci-quirk](ci-quirk.md) — CI is Node 22, this host 24'), 'with the index line its author wrote');
  assert.ok(!ralf.names(AWB_WIN).includes('rolf-disk.md'));
  assert.ok(!ralf.names(AWB_WIN).includes('db-login.md'));

  // ── 3. CLI 가 사본을 고친다(Claude Code 가 frontmatter 를 다시 쓴 모양) ──
  const edited = ralf.read(AWB_WIN, 'deploy-flow.md').replace('Push, wait for CI.', 'Push, wait for CI, then check deploy-status.json.').replace('---\n\n', 'modified: 2026-12-26\n---\n\n').replace(/\n/g, '\r\n');
  ralf.write(AWB_WIN, 'deploy-flow.md', edited);
  assert.equal((await run(ralf)).ingested, 1);
  const flowNow = await entryByName('deploy-flow');
  assert.equal(flowNow.body, 'Push, wait for CI, then check deploy-status.json.');
  assert.equal(flowNow.source, 'cli');
  assert.equal(flowNow.source_host_id, ralf.id);
  await run(rolf);
  assert.ok(rolf.read(AWB, 'deploy-flow.md').includes('then check deploy-status.json'), 'the edit reaches the other host');
  // 사본에서 앞의 글로 되돌리는 것은 고친 것이다. 백업에서 되살린 원본(표시 없음)은 예전 글이 지금 글을 되돌리지 않고,
  // AWB 가 붙인 첫 줄도 그대로다.
  const copyNow = rolf.read(AWB, 'deploy-flow.md');
  rolf.write(AWB, 'deploy-flow.md', copyNow.replace('Push, wait for CI, then check deploy-status.json.', 'Push, wait for CI.'));
  await run(rolf);
  assert.equal((await entryByName('deploy-flow')).body, 'Push, wait for CI.');
  rolf.write(AWB, 'deploy-flow.md', rolf.read(AWB, 'deploy-flow.md').replace('Push, wait for CI.', 'Push, wait for CI, then check deploy-status.json.'));
  await run(rolf);
  rolf.write(AWB, 'deploy-flow.md', '---\nname: deploy-flow\ndescription: CI first, then the poll timer\n---\n\nPush, wait for CI.\n');
  rolf.write(AWB, 'old-note.md', oldNoteFile);
  const restored = await run(rolf);
  assert.deepEqual([restored.status, restored.ingested, restored.written], ['synced', 0, 2], JSON.stringify(restored));
  assert.deepEqual((await api('GET', '/review')).body.issues.map((i) => i.name), ['db-login'], 'nobody is asked');
  assert.equal((await entryByName('deploy-flow')).body, 'Push, wait for CI, then check deploy-status.json.');
  assert.equal((await entryByName('old-note')).body, oldNote.body);
  assert.ok(rolf.read(AWB, 'deploy-flow.md').includes('then check deploy-status.json') && rolf.read(AWB, 'old-note.md').includes(`> Written on ${rolfRow.name}`));
  // 색인의 줄, 범위, 이름도 그 자리에서 고칠 수 있다.
  rolf.write(AWB, 'MEMORY.md', rolf.read(AWB, 'MEMORY.md').replace('CI is Node 22, this host 24', 'CI is Node 22; check with 22 before a push'));
  rolf.write(AWB, 'ci-quirk.md', rolf.read(AWB, 'ci-quirk.md').replace('scope: project', 'scope: shared'));
  rolf.write(AWB, 'log-place.md', rolf.read(AWB, 'old-note.md').replace('name: old-note', 'name: log-place'));
  rolf.files.delete(rolf.file(AWB, 'old-note.md'));
  assert.equal((await run(rolf)).status, 'synced');
  const quirkNow = await entryByName('ci-quirk');
  assert.deepEqual([quirkNow.id, quirkNow.scope, quirkNow.scope_reason, quirkNow.hook], [quirk.id, 'shared', 'marked', 'CI is Node 22; check with 22 before a push']);
  assert.equal(await entryByName('old-note'), null);
  assert.equal((await entryByName('log-place')).id, oldNote.id, 'a file renamed on the host renames the entry');
  assert.equal((await api('GET', '')).body.review.issues, 1, 'only the withheld file waits');
  await run(ralf);
  assert.ok(ralf.names(AWB_WIN).includes('log-place.md') && !ralf.names(AWB_WIN).includes('old-note.md'));
  assert.ok(ralf.read(AWB_WIN, 'MEMORY.md').includes('check with 22 before a push') && !ralf.read(AWB_WIN, 'MEMORY.md').includes('old-note'));

  // 양쪽이 다르게 바뀌면 덮어쓰지 않는다.
  await api('PATCH', `/entries/${flow.id}`, { body: 'AWB says: deploys follow CI.' });
  rolf.write(AWB, 'deploy-flow.md', rolf.read(AWB, 'deploy-flow.md').replace('then check deploy-status.json', 'then read deploy.log'));
  const hostText = rolf.read(AWB, 'deploy-flow.md');
  await run(rolf);
  assert.equal(rolf.read(AWB, 'deploy-flow.md'), hostText, 'no silent overwrite');
  const both = (await api('GET', '/review')).body.issues.find((i) => i.kind === 'both_changed');
  assert.equal(both.name, 'deploy-flow');
  assert.ok(both.host_side.body.includes('then read deploy.log'));
  assert.equal((await api('GET', '')).body.review.issues, 2, 'the withheld secret file and this conflict are both open');
  assert.equal((await api('PUT', `/issues/${both.id}`, { resolution: 'awb' }, stranger)).status >= 403, true);
  assert.equal((await api('PUT', `/issues/${both.id}`, { resolution: 'host' })).body.status, 'resolving');
  await run(rolf);
  assert.ok((await entryByName('deploy-flow')).body.includes('then read deploy.log'), 'the chosen side wins');
  assert.equal((await ds.getRepository('MemoryIssue').findOneBy({ id: both.id })).status, 'closed');
  assert.equal((await api('GET', '')).body.review.issues, 1, 'only the withheld file is left');

  // ── 4. 지우기 ──
  await run(ralf);
  // Ralf 의 사본은 지우기 전에 CLI 가 고쳐 둔 상태다(아직 AWB 가 못 본 변경).
  ralf.write(AWB_WIN, 'deploy-flow.md', ralf.read(AWB_WIN, 'deploy-flow.md').replace('then read deploy.log', 'then read deploy.log and the timer'));
  const beforeDelete = rolf.names(AWB);
  assert.equal((await api('DELETE', `/entries/${flow.id}`)).status, 200);
  const removed = await run(rolf);
  assert.equal(removed.deleted, 1);
  assert.deepEqual(rolf.names(AWB), beforeDelete.filter((n) => n !== 'deploy-flow.md'), 'only that file goes');
  assert.equal(rolf.outside(AWB), '# Notes\n\n- plain line the CLI wrote', 'CLI lines survive a delete');
  assert.ok(!rolf.read(AWB, 'MEMORY.md').includes('deploy-flow'));
  // 되돌리면 같은 항목이 되살아나고 호스트에도 다시 놓인다. 다시 지운다.
  const [deleted] = await versions(flow.id);
  assert.equal(deleted.action, 'deleted');
  assert.equal((await api('POST', `/versions/${deleted.id}/restore`, {}, stranger)).status >= 403, true);
  assert.equal((await api('POST', `/versions/${deleted.id}/restore`, {})).body.id, flow.id);
  await run(rolf);
  assert.ok(rolf.names(AWB).includes('deploy-flow.md'));
  await api('DELETE', `/entries/${flow.id}`);
  await run(rolf);
  assert.ok(!rolf.names(AWB).includes('deploy-flow.md'));
  // 호스트에서 고친 사본은 지우지 않고 묻는다.
  await run(ralf);
  assert.ok(ralf.names(AWB_WIN).includes('deploy-flow.md'));
  assert.ok(ralf.read(AWB_WIN, 'deploy-flow.md').includes('and the timer'));
  const kept = (await api('GET', '/review')).body.issues.find((i) => i.kind === 'kept_after_removal');
  assert.equal(kept.host_id, ralf.id);
  await api('PUT', `/issues/${kept.id}`, { resolution: 'awb' });
  await run(ralf);
  assert.ok(!ralf.names(AWB_WIN).includes('deploy-flow.md'));
  // 호스트가 지운 사본은 다시 쓰지 않고 묻는다.
  rolf.files.delete(rolf.file(AWB, 'reply-in-korean.md'));
  await run(rolf);
  assert.ok(!rolf.names(AWB).includes('reply-in-korean.md'));
  const gone = (await api('GET', '/review')).body.issues.find((i) => i.kind === 'deleted_on_host');
  assert.equal(gone.name, 'reply-in-korean');
  assert.ok(await entryByName('reply-in-korean'), 'the entry is not discarded without a decision');
  await api('PUT', `/issues/${gone.id}`, { resolution: 'awb' });
  await run(rolf);
  assert.ok(rolf.names(AWB).includes('reply-in-korean.md'));

  // ── 1b. 프로젝트가 아닌 폴더 ──
  const folder = await api('POST', '/folders', { host_id: rolf.id, path: `${OPS}/`, label: 'Operator' });
  assert.equal(folder.status, 201);
  assert.equal(folder.body.path, OPS);
  await run(rolf);
  assert.deepEqual(rolf.names(OPS), ['MEMORY.md', 'ci-quirk.md', 'reply-in-korean.md', 'rolf-disk.md', 'rolf-gpu.md'], 'shared + host, no project entries');
  rolf.write(OPS, 'ops-habit.md', 'Report in three lines.\n');
  await run(rolf);
  const habit = await entryByName('ops-habit');
  assert.deepEqual([habit.scope, habit.host_id, habit.folder, habit.description], ['local', rolf.id, OPS, 'Report in three lines.']);
  assert.ok(!rolf.names(AWB).includes('ops-habit.md'));
  // 프로젝트가 아닌 폴더에서 쓴 한 프로젝트 이야기는 그 프로젝트로 가고, 쓴 폴더에도 남는다. 일하는 방식은 공용이다.
  rolf.write(OPS, 'elsewhere-status.md', '---\nname: elsewhere-status\ndescription: where the work stands\nmetadata:\n  type: project\n---\n\nMilestone 2 is open.\n');
  rolf.write(OPS, 'pull-first.md', '---\nname: pull-first\ndescription: Pull before starting\nmetadata:\n  type: feedback\n---\n\nPull before starting work.\n');
  await run(rolf);
  await run(rolf);
  const status2 = await entryByName('elsewhere-status');
  assert.deepEqual([status2.scope, status2.project_id, status2.scope_reason, status2.scope_detail], ['project', other.id, 'names_project', 'elsewhere']);
  assert.ok(rolf.names(OPS).includes('elsewhere-status.md') && rolf.names('/repo/elsewhere').includes('elsewhere-status.md') && !rolf.names(AWB).includes('elsewhere-status.md'));
  assert.deepEqual([(await entryByName('pull-first')).scope, (await entryByName('pull-first')).scope_reason], ['shared', 'work_habit']);
  assert.ok(rolf.names(AWB).includes('pull-first.md'));
  // 사람이 범위를 정하면 쓴 폴더의 사본은 더 두지 않는다. 되돌릴 수 있다.
  const placed = await api('PATCH', `/entries/${status2.id}`, { scope: 'project', project_id: project.id });
  assert.deepEqual([placed.body.scope_reason, placed.body.origin_folder], ['chosen', '']);
  await run(rolf);
  assert.ok(!rolf.names(OPS).includes('elsewhere-status.md') && !rolf.names('/repo/elsewhere').includes('elsewhere-status.md') && rolf.names(AWB).includes('elsewhere-status.md'));
  const [, filed] = await versions(status2.id);
  const back = (await api('POST', `/versions/${filed.id}/restore`, {})).body;
  assert.deepEqual([back.project_id, back.scope_reason, back.origin_folder], [other.id, 'names_project', OPS]);
  await api('DELETE', `/entries/${status2.id}`);
  await api('DELETE', `/entries/${(await entryByName('pull-first')).id}`);
  await run(rolf);

  // 두 호스트가 같은 주제를 따로 써 두었으면 하나로 합친다. 더 새로운 글을 쓰고, 이전 글은 기록에 남는다.
  rolf.write(AWB, 'two-hosts.md', '---\nname: two-hosts\ndescription: the limit\n---\n\nThe limit is 20.\n', '2026-11-01T00:00:00.000Z');
  ralf.write(AWB_WIN, 'two-hosts.md', '---\nname: two-hosts\ndescription: the limit\n---\n\nThe limit is 40.\n', '2026-12-01T00:00:00.000Z');
  await run(rolf);
  await run(ralf);
  await run(rolf);
  const twice = await ds.getRepository('MemoryEntry').findBy({ account_id: account.id, name: 'two-hosts' });
  assert.equal(twice.length, 1, 'one entry, not one per host');
  assert.deepEqual([twice[0].body, twice[0].source_host_id, new Date(twice[0].content_at).toISOString()], ['The limit is 40.', ralf.id, '2026-12-01T00:00:00.000Z']);
  assert.ok(rolf.read(AWB, 'two-hosts.md').includes('The limit is 40.') && ralf.read(AWB_WIN, 'two-hosts.md').includes('The limit is 40.'));
  const [, earlier] = await versions(twice[0].id);
  assert.equal((await api('GET', `/versions/${earlier.id}`)).body.body, 'The limit is 20.', 'the earlier text stays in the history');
  await api('DELETE', `/entries/${twice[0].id}`);
  await run(rolf);
  await run(ralf);

  // ── 화면 ──
  const overview = (await api('GET', '')).body;
  const rolfStatus = overview.hosts.find((h) => h.host_id === rolf.id);
  assert.equal(rolfStatus.status, 'synced');
  const awbFolder = rolfStatus.folders.find((f) => f.folder === AWB);
  assert.equal(awbFolder.project_id, project.id);
  assert.equal(awbFolder.withheld, 1);
  assert.equal(awbFolder.index_lines, rolf.read(AWB, 'MEMORY.md').trimEnd().split('\n').length);
  assert.equal(awbFolder.index_bytes, Buffer.byteLength(rolf.read(AWB, 'MEMORY.md')));
  assert.ok(awbFolder.managed_lines >= 4);
  assert.equal(overview.hosts.find((h) => h.host_id === oldRow.id).status, 'unsupported');
  assert.ok(overview.entries.every((e) => e.body === undefined && typeof e.body_bytes === 'number'));
  assert.deepEqual([overview.limits.index_lines, overview.limits.index_bytes], [200, 25000]);

  // ── 6. MCP ──
  await ds.getRepository('AgentSessionExecution').insert({ account_id: account.id, manager_id: rolf.id, cli: 'claude', session_id: 'native' });
  const client = (apiKey, extraHeaders = {}) => {
    const mcp = new McpClient({ baseUrl: base, apiKey, extraHeaders });
    t.after(() => mcp.close());
    return mcp;
  };
  const native = client(rolf.key, { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': 'native' });
  const plain = client(rolf.key);
  assert.equal((await plain.callTool('save_memory', { name: 'x', scope: 'shared', body: 'y' })).error.code, 'native_session_required');
  const runtime = await createApiKey(app, getDataSourceToken, rolf.id, { accountId: account.id });
  await ds.getRepository('ApiKey').update(runtime.id, { name: 'runtime:worker:rt-1234567890123456' });
  assert.equal((await client(runtime.raw_key, { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': 'native' }).callTool('delete_memory', { id: gpu.id })).error.code, 'host_key_required');

  const saved = await native.callTool('save_memory', { name: 'ship-ready', scope: 'project', project_id: project.id, description: 'What done means', body: 'Deployed and verified.' });
  assert.equal(saved.action, 'created', JSON.stringify(saved));
  assert.equal(saved.entry.project_id, project.id);
  assert.equal((await native.callTool('save_memory', { name: 'ship-ready', scope: 'project', project_id: project.id, body: `key ${SECRET}` })).error.code, 'memory_secret');
  const moved = await native.callTool('save_memory', { id: saved.entry.id, name: 'ship-ready', scope: 'shared' });
  assert.equal(moved.entry.scope, 'shared');
  assert.equal(moved.entry.project_id, '');

  const listed = await plain.callTool('list_memory', { project_id: project.id });
  assert.deepEqual(listed.entries.map((e) => e.name).sort(), ['ci-quirk', 'log-place', 'reply-in-korean', 'rolf-disk', 'rolf-gpu', 'ship-ready']);
  assert.equal((await plain.callTool('get_memory', { name: 'rolf-gpu' })).body, 'Rolf has an RTX 3060.');
  const knowledge = await plain.callTool('get_knowledge', { project_id: project.id });
  assert.ok(knowledge.memory.some((m) => m.name === 'rolf-gpu' && m.scope === 'host'), 'get_knowledge carries the caller host\'s memory');
  assert.ok(knowledge.memory.some((m) => m.name === 'log-place' && m.scope === 'project'));
  const fromRalf = await client(ralf.key).callTool('get_knowledge', { project_id: project.id });
  assert.ok(!fromRalf.memory.some((m) => m.scope === 'host'), 'another host does not get Rolf\'s host memory');

  // 티켓 런은 제안만 한다 — 소유자가 승인해야 바뀐다.
  const child = client(runtime.raw_key, { 'X-AWB-Client-Type': 'runtime-child', 'X-AWB-Run-Id': 'run-1' });
  const proposed = await child.callTool('propose_memory_change', { name: 'retry-rule', scope: 'shared', description: 'Retry once', body: 'Retry a flaky test once.', reason: 'Seen twice this week.' });
  assert.equal(proposed.status, 'pending', JSON.stringify(proposed));
  assert.equal(await entryByName('retry-rule'), null);
  assert.equal((await native.callTool('propose_memory_change', { name: 'x', scope: 'shared', body: 'y', reason: 'z' })).error !== undefined, true);
  const status = await native.callTool('get_memory_status', {});
  assert.equal(status.proposals.length, 1);
  assert.ok(status.hosts.some((h) => h.host_id === rolf.id));
  await native.callTool('review_memory_proposal', { proposal_id: proposed.id, approve: true });
  assert.equal((await entryByName('retry-rule')).source, 'proposal');

  // 합치기 — 합친 쪽으로 링크가 이어지고, 옛 이름으로 읽어도 닿고, 옛 파일은 묻지 않고 치워진다.
  const linking = await native.callTool('save_memory', { name: 'release-check', scope: 'shared', description: 'Before a release', body: 'See [[ship-ready]].' });
  await run(rolf);
  assert.ok(rolf.names(AWB).includes('ship-ready.md'));
  const dropped = await native.callTool('delete_memory', { name: 'ship-ready', scope: 'shared', replaced_by: gpu.id, reason: 'merged' });
  assert.equal(dropped.deleted.name, 'ship-ready');
  assert.equal((await ds.getRepository('MemoryEntry').findOneBy({ id: linking.entry.id })).body, 'See [[rolf-gpu]].');
  assert.equal((await plain.callTool('get_memory', { name: 'ship-ready' })).name, 'rolf-gpu');
  const history = await native.callTool('get_memory_history', { id: saved.entry.id });
  assert.deepEqual(history.versions.map((v) => v.action), ['deleted', 'moved', 'created']);
  assert.equal(history.versions[0].note, 'merged');
  assert.equal((await native.callTool('restore_memory_version', { version_id: history.versions[1].version_id })).restored.id, saved.entry.id);
  assert.equal((await native.callTool('delete_memory', { id: saved.entry.id, replaced_by: gpu.id })).deleted.name, 'ship-ready');
  assert.deepEqual((await native.callTool('set_memory_sync', { mode: 'all', paused_hosts: [ralfRow.name] })).copying, { mode: 'all', project_ids: [], other_folders: [], paused_hosts: [ralf.id], paused_folders: [] });
  assert.deepEqual((await native.callTool('get_memory_status', {})).copying, { mode: 'all', projects: [], other_folders: [{ host: rolfRow.name, path: OPS, label: 'Operator', on: true }], paused_hosts: [ralfRow.name], paused_folders: [] });
  // all 이면 나중에 만든 프로젝트도 저절로 들어간다. 빼 둔 폴더만은 읽지도 쓰지도 않고, 껐다 켜도 계속 빠져 있다.
  const leftOut = [{ host_id: rolf.id, path: OPS }];
  assert.deepEqual((await native.callTool('set_memory_sync', { paused_hosts: [], paused_folders: [{ host_id: rolfRow.name, path: `${OPS}/` }] })).copying, { mode: 'all', project_ids: [], other_folders: [], paused_hosts: [], paused_folders: leftOut });
  assert.equal((await api('PUT', '/copying', { paused_folders: [{ host_id: rolf.id, path: 'ops' }] })).status, 400);
  assert.deepEqual((await api('PUT', '/copying', { mode: 'off' })).body.paused_folders, leftOut);
  assert.deepEqual((await api('PUT', '/copying', { mode: 'all' })).body.paused_folders, leftOut);
  const { copying } = await native.callTool('get_memory_status', {});
  assert.deepEqual([copying.other_folders.map((f) => [f.path, f.on]), copying.paused_folders], [[[OPS, false]], [{ host: rolfRow.name, path: OPS }]]);
  rolf.write(OPS, 'left-alone.md', '---\nname: left-alone\ndescription: Not for AWB\n---\n\nStays on this host.\n');
  await createProject(app, getDataSourceToken, account.id, { name: 'later', hostFolders: [{ hostId: rolf.id, path: '/repo/later' }] });
  const readFrom = rolf.log.length;
  assert.equal((await run(rolf)).status, 'synced');
  assert.ok(rolf.names('/repo/later').includes('reply-in-korean.md'), 'a project added later gets its copies without touching the setting');
  assert.equal(await entryByName('left-alone'), null);
  assert.ok(rolf.log.slice(readFrom).every((r) => r.op !== 'inventory' || !r.project_dirs.includes(OPS)), 'the folder left out is not even read');
  await api('PUT', '/copying', { paused_folders: [] });
  await run(rolf);
  assert.equal((await entryByName('left-alone')).scope, 'local');
  const synced = await native.callTool('sync_memory', { host_id: rolfRow.name });
  assert.equal(synced.results[0].status, 'synced', JSON.stringify(synced));
  assert.ok(rolf.names(AWB).includes('retry-rule.md'));
  assert.ok(!rolf.names(AWB).includes('ship-ready.md'));

  // 쓸 것이 많으면 나눠 보낸다. 중간에 답이 끊겨도 끝난 만큼은 기억하고, 이미 놓인 파일은 다시 쓰지 않는다.
  const bulk = Array.from({ length: 50 }, (_, i) => `bulk-${i}`);
  for (const name of bulk) rolf.write('/repo/elsewhere', `${name}.md`, `---\nname: ${name}\ndescription: note ${name}\n---\n\nText of ${name}.\n`);
  const sentFrom = rolf.log.length;
  rolf.answers = 1;
  const cut = await sync.syncHost(account.id, rolf.id);
  assert.deepEqual([cut.status, cut.ingested, cut.written], ['error', 50, 40], JSON.stringify(cut));
  const batches = rolf.log.slice(sentFrom).filter((r) => r.op === 'batch');
  assert.deepEqual(batches.map((r) => [r.ops.length, r.project_dirs]), [[40, ['/repo/elsewhere']], [10, ['/repo/elsewhere']], [1, ['/repo/elsewhere']]]);
  rolf.answers = Infinity;
  const retryFrom = rolf.log.length;
  const caughtUp = await sync.syncHost(account.id, rolf.id);
  assert.deepEqual([caughtUp.status, caughtUp.ingested, caughtUp.written], ['synced', 0, 0], JSON.stringify(caughtUp));
  assert.deepEqual(rolf.log.slice(retryFrom).filter((r) => r.op === 'batch'), [], 'what is already in place is not written again');
  const bulkIndex = rolf.read('/repo/elsewhere', 'MEMORY.md');
  for (const name of bulk) assert.ok(fmt.parseMemoryFile(rolf.read('/repo/elsewhere', `${name}.md`), `${name}.md`).entryId && bulkIndex.includes(`(${name}.md)`), name);
  // 답을 받지 못한 사본도 AWB 의 사본이다 — 항목을 지우면 묻지 않고 사라진다.
  await api('DELETE', `/entries/${(await entryByName('bulk-49')).id}`);
  await run(rolf);
  assert.ok(!rolf.names('/repo/elsewhere').includes('bulk-49.md'));
});
