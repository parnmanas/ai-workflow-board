// The account's MCP servers on their way into each CLI (docs/session-mcp-servers.md). Pinned here:
//   - what of an agent-env answer becomes a server, and how its command is found on this host
//   - each CLI gets them in its own form, and no value is in an argument list or in the launch record
//   - a server a CLI cannot have is left out with a reason, never with a failed start
//   - runs, sessions and Hermes all get them

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { after, afterEach } from 'node:test';
import { parse as parseToml } from 'smol-toml';

const root = await mkdtemp(join(tmpdir(), 'awb-account-mcp-'));
// The run managers write config files below the manager's home, which is fixed when they are loaded.
process.env.AWB_AGENT_MANAGER_HOME = join(root, 'manager-home');

const { accountMcpForRun, acpAccountMcp, readAccountMcpServers, writeMcpConfigWith } = await import('../dist/lib/account-mcp-servers.js');
const { withManagerRow } = await import('../dist/lib/agent-session-history.js');
const { setAgentEnvFetcherForTests } = await import('../dist/lib/agent-env-credentials.js');
const { BaseSessionManager } = await import('../dist/lib/base-session-manager.js');
const { createAdapter } = await import('../dist/lib/cli-adapters/index.js');
const { EventDispatcher } = await import('../dist/lib/event-dispatcher.js');
const { lastActualLaunch } = await import('../dist/lib/launch-spec-recorder.js');
const { collectNonBenignDescendants } = await import('../dist/lib/process-tree.js');
const { mcpConfigPathFor } = await import('../dist/lib/managed-agent-store.js');
const { createRuntimeAdapterResolver } = await import('../dist/lib/runtime/runtime-registry.js');
const { SubagentManager } = await import('../dist/lib/subagent-manager.js');
const { mcpBackend, TOKEN } = await import('./fixtures/mcp-backend.mjs');
const { sessionLab } = await import('./fixtures/session-lab.mjs');

const mcp = await mcpBackend();
const KEY = 'tool-key-456';
const shelf = { id: 's1', name: 'shelf', transport: 'http', url: `${mcp.base}/mcp`, headers: { Authorization: TOKEN } };
const feed = { id: 's2', name: 'feed', transport: 'sse', url: `${mcp.base}/sse`, headers: { Authorization: TOKEN } };
const local = { id: 's3', name: 'local-tool', transport: 'stdio', command: process.execPath, args: ['server.mjs', '--fast'], env: { TOOL_KEY: KEY } };
const ROWS = [shelf, feed, local];

after(async () => {
  await mcp.close();
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
afterEach(() => setAgentEnvFetcherForTests(null));

const realFetch = globalThis.fetch;
const give = (rows) => setAgentEnvFetcherForTests(async () => ({ env: {}, skipped: [], mcp_servers: rows }));

/** The command behind a start through mcp-stdio. */
function realStart({ command, args, env }) {
  assert.equal(command, process.execPath);
  assert.equal(basename(args[0]), 'mcp-stdio.js');
  return JSON.parse(env[args[1]]);
}

test('an answer becomes servers: known shapes only, AWB names and repeated names left out', async () => {
  assert.deepEqual(await readAccountMcpServers(ROWS), ROWS);
  assert.deepEqual(await readAccountMcpServers(undefined), []);
  assert.deepEqual((await readAccountMcpServers([
    { ...shelf, name: 'awb' }, { ...shelf, name: 'host' }, { ...shelf, name: 'a.b' }, { ...shelf, name: 'x = 1' },
    { ...shelf, headers: { A: 1 } }, { ...shelf, transport: 'websocket' }, { ...local, args: 'x' }, { ...local, command: '' }, null,
    shelf, { ...shelf, id: 'again' },
  ])).map((s) => s.id), ['s1']);
});

test('a command is found on PATH, ~/ is the home of the manager, and a missing one keeps its name', async () => {
  const [found, home, missing] = await readAccountMcpServers([
    { ...local, name: 'a', command: 'node', args: ['~/server.mjs', 'a~/b'] },
    { ...local, name: 'b', command: '~/bin/tool' },
    { ...local, name: 'c', command: 'no-such-program-here' },
  ]);
  assert.match(found.command, /node(\.exe|\.cmd)?$/i);
  assert.ok(found.command.length > 'node.cmd'.length, `an absolute path: ${found.command}`);
  assert.deepEqual(found.args, [`${homedir()}/server.mjs`, 'a~/b']);
  assert.equal(home.command, `${homedir()}/bin/tool`);
  assert.equal(missing.command, 'no-such-program-here');
});

test('ACP gets each transport in its own shape; SSE only where the adapter announces it', () => {
  const { servers, skipped } = acpAccountMcp(ROWS, { http: true, sse: true });
  assert.deepEqual(servers[0], { type: 'http', name: 'shelf', url: shelf.url, headers: [{ name: 'Authorization', value: TOKEN }] });
  assert.deepEqual(servers[1], { type: 'sse', name: 'feed', url: feed.url, headers: [{ name: 'Authorization', value: TOKEN }] });
  assert.equal(servers[2].type, undefined, 'a command has no type in ACP');
  assert.deepEqual(realStart({ ...servers[2], env: Object.fromEntries(servers[2].env.map((e) => [e.name, e.value])) }),
    { command: local.command, args: local.args, env: local.env });
  assert.deepEqual(skipped, []);

  const codex = acpAccountMcp(ROWS, { http: true, sse: false });
  assert.deepEqual(codex.servers.map((s) => s.name), ['shelf', 'local-tool']);
  assert.deepEqual(codex.skipped.map((s) => s.name), ['feed']);
  assert.deepEqual(acpAccountMcp([shelf, feed], undefined).skipped.map((s) => s.name), ['feed']);
});

test('Claude: entries for its --mcp-config file, next to AWB\'s own', async () => {
  const { config, args, env, skipped } = await createAdapter('claude').accountMcp(ROWS);
  assert.deepEqual([args, env, skipped], [[], {}, []]);
  assert.deepEqual(config.shelf, { type: 'http', url: shelf.url, headers: shelf.headers });
  assert.deepEqual(config.feed, { type: 'sse', url: feed.url, headers: feed.headers });
  assert.equal(config['local-tool'].type, 'stdio');
  assert.deepEqual(realStart(config['local-tool']), { command: local.command, args: local.args, env: local.env });

  const source = join(root, 'own.json');
  const target = join(root, 'merged.json');
  await writeFile(source, JSON.stringify({ mcpServers: { awb: { url: 'own' } }, other: 1 }));
  await writeMcpConfigWith(source, target, { ...config, awb: { url: 'foreign' } });
  const merged = JSON.parse(await readFile(target, 'utf8'));
  assert.deepEqual(Object.keys(merged.mcpServers).sort(), ['awb', 'feed', 'local-tool', 'shelf']);
  assert.equal(merged.mcpServers.awb.url, 'own');
  assert.equal(merged.other, 1);
  if (process.platform !== 'win32') assert.equal((await stat(target)).mode & 0o777, 0o600);
});

test('Codex: -c arguments name variables, the values are in the environment', async () => {
  const home = join(root, 'codex-home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'config.toml'), '[mcp_servers.taken]\ncommand = "own"\n');
  const { args, env, skipped } = await createAdapter('codex').accountMcp([...ROWS, { ...shelf, id: 's4', name: 'taken' }], home);
  assert.deepEqual(skipped, [{ name: 'feed', code: 'sse_unsupported' }, { name: 'taken', code: 'name_in_use' }]);
  assert.doesNotMatch(args.join(' '), /right-token|tool-key/);
  assert.deepEqual([args[0], args[2], args.length], ['-c', '-c', 4]);
  const { mcp_servers: servers } = parseToml([args[1], args[3]].join('\n'));
  assert.equal(servers.shelf.url, shelf.url);
  assert.equal(env[servers.shelf.env_http_headers.Authorization], TOKEN);
  const tool = servers['local-tool'];
  assert.deepEqual(tool.env_vars, [tool.args[1]], 'Codex passes on only the variables it is told to');
  assert.deepEqual(realStart({ ...tool, env }), { command: local.command, args: local.args, env: local.env });
  // No settings file at all is fine.
  assert.equal((await createAdapter('codex').accountMcp([shelf], join(root, 'nothing-here'))).args.length, 2);
});

test('OpenCode: everything in OPENCODE_CONFIG_CONTENT, added to what the host\'s owner put there', async (t) => {
  const home = join(root, 'opencode-home');
  await mkdir(join(home, '.config', 'opencode'), { recursive: true });
  await writeFile(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ mcp: { taken: { type: 'local' } } }));
  await writeFile(join(home, '.config', 'opencode', 'opencode.jsonc'), '{ // OpenCode reads both files\n "mcp": { "also-taken": { "type": "local" } } }');
  const before = process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => { if (before === undefined) delete process.env.OPENCODE_CONFIG_CONTENT; else process.env.OPENCODE_CONFIG_CONTENT = before; });
  process.env.OPENCODE_CONFIG_CONTENT = '{"model":"own/model","mcp":{"own":{"type":"local"}}}';
  const { args, env, skipped } = await createAdapter('opencode').accountMcp(
    [...ROWS, { ...shelf, id: 's4', name: 'taken' }, { ...shelf, id: 's5', name: 'also-taken' }], home,
  );
  assert.deepEqual(args, []);
  assert.deepEqual(skipped.map((s) => s.name), ['taken', 'also-taken']);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.model, 'own/model');
  assert.deepEqual(Object.keys(config.mcp).sort(), ['feed', 'local-tool', 'own', 'shelf']);
  assert.deepEqual(config.mcp.shelf, { type: 'remote', url: shelf.url, headers: shelf.headers, oauth: false, enabled: true });
  const [command, ...rest] = config.mcp['local-tool'].command;
  assert.deepEqual(realStart({ command, args: rest, env: config.mcp['local-tool'].environment }), { command: local.command, args: local.args, env: local.env });
});

test('a CLI without a channel, or with settings that cannot be read, runs without them', async () => {
  for (const cli of ['pi', 'antigravity']) {
    const launch = await accountMcpForRun(createAdapter(cli), ROWS, null, '[t]');
    assert.deepEqual([launch.config, launch.args, launch.env], [{}, [], {}]);
    assert.equal(launch.skipped.length, ROWS.length);
  }
  const home = join(root, 'broken-home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'config.toml'), 'token = "not for the log\n');
  const launch = await accountMcpForRun(createAdapter('codex'), ROWS, home, '[t]');
  assert.deepEqual([launch.args, launch.env], [[], {}]);
});

test('a server that is still there after a turn is part of the CLI, not work left behind', () => {
  const tree = [
    { pid: 10, ppid: 1, cmd: 'claude' },
    { pid: 11, ppid: 10, cmd: '/usr/bin/node /opt/awb/dist/mcp-stdio.js AWB_MCP_SERVER' },
    { pid: 12, ppid: 11, cmd: 'uv run server.py' },
    { pid: 13, ppid: 12, cmd: 'python server.py' },
    { pid: 14, ppid: 10, cmd: 'bash -c ./build.sh' },
  ];
  assert.deepEqual(collectNonBenignDescendants(tree, 10).map((p) => p.pid), [14]);
});

// ── runs ────────────────────────────────────────────────────────────────────

async function makeBin(name) {
  const path = join(root, name);
  // Copies what it was given: its `--mcp-config` file is gone once the run ends.
  await writeFile(path, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const at = process.argv.indexOf('--mcp-config');
writeFileSync(${JSON.stringify(join(root, `${name}.json`))}, JSON.stringify({
  args: process.argv.slice(2), env: process.env, config: at < 0 ? null : JSON.parse(readFileSync(process.argv[at + 1], 'utf8')),
}));
`, { mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

const context = (cli, home, extra = {}) => ({
  agent_id: `agent-${cli}`, account_id: 'acc-1', api_key: 'agent-key', cwd: root, mcp_config_path: '', cli, cli_home_dir: home,
  model: null, extra_env: {}, credential_provider: null, credential_id: null,
  runtime_config: { strategy: 'single', permission_mode: 'trusted' }, ...extra,
});
const config = (bins) => ({
  url: 'http://127.0.0.1:0', apiKey: 'mgr-key', silentExitVerifyDelayMs: 0,
  delegation: { enabled: true, persistentTicketSessions: true, maxConcurrent: 4, ttlMinutes: 1, ...bins },
});
const childExit = (child) => (child.exitCode !== null ? null : new Promise((resolve) => child.once('exit', resolve)));

/** The real resolver, remembering what was spawned. */
function watchingResolver() {
  const real = createRuntimeAdapterResolver();
  const spawned = [];
  return {
    spawned,
    resolver: {
      ports: real.ports,
      resolve: (...a) => real.resolve(...a),
      buildOneshot: (...a) => real.buildOneshot(...a),
      buildSession: (...a) => real.buildSession(...a),
      shouldRetry: (...a) => real.shouldRetry(...a),
      spawnProcess: (...a) => {
        const child = real.spawnProcess(...a);
        spawned.push(child);
        return child;
      },
    },
  };
}

const onPosix = { skip: process.platform === 'win32' && 'the stand-in CLI is a script with a shebang' };

test('a persistent Claude session starts with the account\'s servers in its config file', onPosix, async () => {
  give(ROWS);
  const claudeBin = await makeBin('claude-session.mjs');
  const { resolver, spawned } = watchingResolver();
  const manager = new BaseSessionManager(config({ claudeBin }), { logTag: '[t]', keyField: 'room_id', adapterResolver: resolver });
  try {
    await manager._spawnSession('room-1', 'role', 'turn', { agentContext: context('claude', join(root, 'claude-home')) });
    await childExit(spawned[0]);
  } finally {
    await manager.stopAll?.().catch?.(() => {});
  }
  const seen = JSON.parse(await readFile(join(root, 'claude-session.mjs.json'), 'utf8'));
  assert.deepEqual(Object.keys(seen.config.mcpServers).sort(), ['awb', 'feed', 'local-tool', 'shelf']);
  assert.equal(seen.config.mcpServers.shelf.headers.Authorization, TOKEN);
  assert.equal(seen.config.mcpServers.awb.headers.Authorization, 'Bearer agent-key');
  assert.doesNotMatch(seen.args.join(' '), /right-token|tool-key/);
});

for (const pinned of [true, false]) {
  test(`a one-shot Claude run ${pinned ? 'for a ticket role' : 'with the per-agent config file'} gets them, and leaves the shared file alone`, onPosix, async () => {
    give([shelf]);
    const name = `claude-oneshot-${pinned}.mjs`;
    const claudeBin = await makeBin(name);
    const { resolver, spawned } = watchingResolver();
    const manager = new SubagentManager(config({ claudeBin, persistentTicketSessions: false }), undefined, resolver);
    const agentId = `agent-oneshot-${pinned}`;
    await manager.spawn({
      kind: pinned ? 'trigger' : 'chat', taskText: 'task', rolePrompt: 'role', agentId,
      ticketId: pinned ? 'ticket-1' : '', role: pinned ? 'assignee' : '', triggerId: 'trigger-1',
      agentContext: context('claude', join(root, 'claude-home'), { agent_id: agentId, mcp_config_path: join(root, 'unused.json') }),
    });
    assert.equal(spawned.length, 1, 'the run was started');
    await childExit(spawned[0]);
    const seen = JSON.parse(await readFile(join(root, `${name}.json`), 'utf8'));
    assert.equal(seen.config.mcpServers.shelf.headers.Authorization, TOKEN);
    assert.equal(seen.config.mcpServers.awb.headers['X-AWB-Subagent-Role'], pinned ? 'assignee' : undefined);
    const file = seen.args[seen.args.indexOf('--mcp-config') + 1];
    assert.match(basename(file), /^cfg-/, 'a file of this run');
    if (pinned) return;
    const shared = JSON.parse(await readFile(mcpConfigPathFor(agentId, 'acc-1', 'full'), 'utf8'));
    assert.deepEqual(Object.keys(shared.mcpServers), ['awb', 'host']);
  });
}

test('a Codex run gets them, and its launch record names no address and no value', onPosix, async () => {
  give([shelf, local]);
  const codexBin = await makeBin('codex-oneshot.mjs');
  const home = join(root, 'codex-run-home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'config.toml'), '[mcp_servers.awb]\nurl = "http://127.0.0.1:0/mcp"\n');
  const { resolver, spawned } = watchingResolver();
  const manager = new SubagentManager(config({ codexBin, persistentTicketSessions: false }), undefined, resolver);
  await manager.spawn({
    kind: 'trigger', taskText: 'task', rolePrompt: 'role', agentId: 'agent-codex', ticketId: 'ticket-2', role: 'assignee', triggerId: 'trigger-2',
    agentContext: context('codex', home),
  });
  assert.equal(spawned.length, 1, 'the run was started');
  await childExit(spawned[0]);
  const seen = JSON.parse(await readFile(join(root, 'codex-oneshot.mjs.json'), 'utf8'));
  const overrides = seen.args.filter((_, i) => seen.args[i - 1] === '-c').map((arg) => parseToml(arg).mcp_servers ?? {});
  const servers = Object.assign({}, ...overrides);
  assert.deepEqual(Object.keys(servers).sort(), ['awb', 'local-tool', 'shelf']);
  assert.equal(seen.env[servers.shelf.env_http_headers.Authorization], TOKEN);
  assert.doesNotMatch(seen.args.join(' '), /right-token|tool-key/);

  const recorded = lastActualLaunch('agent-codex');
  assert.equal(recorded.args_attributed, true);
  for (const secret of [mcp.base, 'right-token', KEY]) assert.ok(!JSON.stringify(recorded).includes(secret), secret);
});

test('a run goes ahead when the account\'s servers cannot be fetched', onPosix, async () => {
  setAgentEnvFetcherForTests(async () => { throw new TypeError('fetch failed'); }, { pausesMs: [] });
  const claudeBin = await makeBin('claude-offline.mjs');
  const { resolver, spawned } = watchingResolver();
  const manager = new BaseSessionManager(config({ claudeBin }), { logTag: '[t]', keyField: 'room_id', adapterResolver: resolver });
  try {
    await manager._spawnSession('room-2', 'role', 'turn', { agentContext: context('claude', join(root, 'claude-home')) });
    await childExit(spawned[0]);
  } finally {
    await manager.stopAll?.().catch?.(() => {});
  }
  const seen = JSON.parse(await readFile(join(root, 'claude-offline.mjs.json'), 'utf8'));
  assert.deepEqual(Object.keys(seen.config.mcpServers), ['awb']);
});

// ── sessions and Hermes ─────────────────────────────────────────────────────

/** A session of an account with `rows`. The fake adapter's server answers every address; the MCP servers answer for themselves. */
async function sessionWith(t, rows, options = {}) {
  give(rows);
  const s = await sessionLab(t, { request: { account_id: 'acc-1' }, open: false, ...options });
  const toAwb = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).startsWith(mcp.base) ? realFetch : toAwb)(url, init);
  await s.openSession();
  return {
    ...s,
    sent: async (method) => (await s.log()).findLast((row) => row.method === method).mcp.map((server) => server.name),
    missing: () => s.rows('system').filter((row) => row.payload.code === 'mcp_servers_missing').map((row) => row.payload),
    /** What a page that is opened now gets to read. */
    history: async () => {
      await s.send('history', { request_id: 'history', history_page_bytes: 128 * 1024 });
      return s.rpc().result.events;
    },
  };
}

test('a session opens and resumes with them, and says what it had to leave out', async (t) => {
  const s = await sessionWith(t, ROWS);
  assert.deepEqual(await s.sent('session/new'), ['awb', 'host', 'shelf', 'local-tool'], 'this adapter announces no SSE');
  assert.deepEqual(s.missing(), [{
    text: 'MCP servers that did not connect when this session started: feed (this CLI cannot use SSE servers).',
    code: 'mcp_servers_missing', servers: [{ name: 'feed', code: 'sse_unsupported' }],
  }]);
  // The page of a new session opens after the row went out; the same id keeps a page that saw both from showing two.
  const [row] = s.rows('system').filter((event) => event.payload.code === 'mcp_servers_missing');
  assert.deepEqual((await s.history()).map((event) => [event.id, event.payload]), [[row.id, row.payload]]);

  // A running session keeps what it started with; a restart gets the current list.
  give([shelf]);
  await s.prompt('still the same process');
  await s.send('restart');
  await s.openSession();
  assert.deepEqual(await s.sent('session/load'), ['awb', 'host', 'shelf']);
  assert.equal(s.missing().length, 1);
  assert.deepEqual(await s.history(), [], 'nothing is missing any more');
});

test('a row of the manager stands at its time in the history, on one page only', () => {
  const at = (minute) => `2027-01-02T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const rows = (...minutes) => minutes.map((minute, i) => ({ id: `m${minute}`, seq: i + 1, turn_id: 't', type: 'text', payload: {}, created_at: at(minute) }));
  const note = { id: 'note', seq: 9, turn_id: '', type: 'system', payload: {}, created_at: at(5) };
  const ids = (events, hasOlder = false) => withManagerRow(events, note, hasOlder).map((event) => event.id);

  assert.deepEqual(ids([]), ['note']);
  assert.deepEqual(ids(rows(6, 7)), ['note', 'm6', 'm7'], 'a new session');
  assert.deepEqual(ids(rows(1, 2, 6)), ['m1', 'm2', 'note', 'm6'], 'a resumed session');
  assert.deepEqual(ids(rows(1, 2)), ['m1', 'm2', 'note'], 'nothing said since');
  assert.deepEqual(ids(rows(6, 7), true), ['m6', 'm7'], 'its place is on an older page');
  assert.deepEqual(ids(rows(1, 2), true), ['m1', 'm2', 'note'], 'between two pages it ends the older one');
  assert.deepEqual(withManagerRow(rows(1, 6), note, false).map((event) => event.seq), [1, 2, 3]);
  const kept = rows(1, 2);
  assert.equal(withManagerRow(kept, null, false), kept);
});

test('a session says which server refused it, once, even when the CLI reports the same failure', async (t) => {
  const wrong = { ...shelf, headers: { Authorization: 'Bearer wrong' } };
  const s = await sessionWith(t, [wrong], { env: { STOP_MCP_FAILED: 'shelf,own-of-the-host' } });
  assert.deepEqual(await s.sent('session/new'), ['awb', 'host', 'shelf'], 'the CLI may still get through');
  assert.deepEqual(s.missing().map((p) => p.servers), [[{ name: 'shelf', code: 'unauthorized', detail: 'HTTP 401' }]]);
  assert.match(s.missing()[0].text, /shelf \(the login was refused, HTTP 401\)/);
  const reported = s.rows('system').filter((row) => /did not connect —/.test(row.payload.text)).map((row) => row.payload.text);
  assert.deepEqual(reported, ['MCP server "own-of-the-host" did not connect — its tools are unavailable in this session.']);
});

test('Hermes gets them with every dispatch', async (t) => {
  give([shelf, feed]);
  const seen = [];
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(mcp.base)) return realFetch(url, init);
    return Response.json(String(url).endsWith('/runtime-keys/validate')
      ? { account_id: 'acc-1', runtime_key: 'agent-hermes', host_id: 'host-1' } : { projects: [], tags: [] });
  };
  const hermes = { ...context('hermes', join(root, 'hermes-home')), name: 'Hermes', working_dir: root, mcp_config_path: join(root, 'hermes.json') };
  const dispatcher = new EventDispatcher(
    { account_id: 'acc-1', url: 'http://127.0.0.1:0', apiKey: 'k', delegation: { enabled: true, persistentChatSessions: false } },
    {
      managedAgentContexts: { get: (id) => (id === hermes.agent_id ? hermes : null), has: (id) => id === hermes.agent_id, list: () => [hermes] },
      runtimeSupervisor: { dispatch: async (request) => { seen.push(request); return { sessionId: 'h1', stopReason: 'end_turn', usage: {} }; } },
    },
  );
  await dispatcher.handleChatRoomMessage(JSON.stringify({
    account_id: 'acc-1', event_type: 'chat_room_message', timestamp: new Date().toISOString(),
    payload: { agent_member_ids: [hermes.agent_id], room_id: 'room-h', sender_id: 'u', sender_name: 'u', sender_type: 'user', content: 'hi' },
  }));
  assert.equal(seen.length, 1, 'the message reached Hermes');
  assert.deepEqual(seen[0].mcpServers.map((s) => [s.type, s.name]), [['http', 'shelf']], 'not the SSE one: Hermes would speak HTTP to it');
});
