// Connecting to the account's MCP servers: the check of Settings → Session MCP servers (`mcp_check`), the try before a CLI
// starts, and the relay every command server starts through.
// Real servers and processes: what matters is which reason an owner reads, and that no value they entered comes back.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { stdioStart } from '../dist/lib/account-mcp-servers.js';
import { AgentSessionRunner } from '../dist/lib/agent-session-runner.js';
import { AgentSessionStore } from '../dist/lib/agent-session-store.js';
import { checkAccountMcpServers, tryMcpServers } from '../dist/lib/mcp-check.js';
import { mcpBackend, TOKEN, TOOLS as tools } from './fixtures/mcp-backend.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/stdio-mcp-server.mjs', import.meta.url));
const command = (name, env = {}, extra = {}) => ({ id: name, name, transport: 'stdio', command: process.execPath, args: [FIXTURE], env, ...extra });
async function backend(t, rows, options) {
  const running = await mcpBackend({ rows, ...options });
  t.after(running.close);
  return running;
}
const http = (name, url, token = TOKEN, transport = 'http') => ({ id: name, name, transport, url, headers: { Authorization: token } });

test('an address: connected with its tools, or the reason it is not', async (t) => {
  const closed = await new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
  const { config, ended } = await backend(t, (base) => [
    http('good', `${base}/mcp`), http('good-sse', `${base}/sse`, TOKEN, 'sse'),
    http('wrong-token', `${base}/mcp`, 'Bearer wrong'), http('wrong-token-sse', `${base}/sse`, 'Bearer wrong', 'sse'),
    http('html', `${base}/html`), http('html-sse', `${base}/html`, TOKEN, 'sse'), http('broken', `${base}/broken`),
    http('closed', `http://127.0.0.1:${closed}/mcp`), http('closed-sse', `http://127.0.0.1:${closed}/sse`, TOKEN, 'sse'),
    http('not-asked', `${base}/mcp`),
  ]);
  const asked = ['good', 'good-sse', 'wrong-token', 'wrong-token-sse', 'html', 'html-sse', 'broken', 'closed', 'closed-sse', 'deleted-meanwhile'];
  const results = await checkAccountMcpServers(config, 'acc-1', asked);
  assert.deepEqual(results, [
    { id: 'good', ok: true, tools, code: null, detail: null },
    { id: 'good-sse', ok: true, tools, code: null, detail: null },
    { id: 'wrong-token', ok: false, tools: [], code: 'unauthorized', detail: 'HTTP 401' },
    { id: 'wrong-token-sse', ok: false, tools: [], code: 'unauthorized', detail: 'HTTP 401' },
    { id: 'html', ok: false, tools: [], code: 'not_mcp', detail: null },
    { id: 'html-sse', ok: false, tools: [], code: 'not_mcp', detail: null },
    { id: 'broken', ok: false, tools: [], code: 'http_error', detail: 'HTTP 500' },
    { id: 'closed', ok: false, tools: [], code: 'unreachable', detail: 'ECONNREFUSED' },
    { id: 'closed-sse', ok: false, tools: [], code: 'unreachable', detail: 'ECONNREFUSED' },
  ]);
  assert.equal(ended.length, 1, 'the check ends the session it opened');
});

test('a server that never answers is given up', async (t) => {
  const { config } = await backend(t, (base) => [http('silent', `${base}/silent`), http('silent-sse', `${base}/silent`, TOKEN, 'sse')]);
  const results = await checkAccountMcpServers(config, 'acc-1', ['silent', 'silent-sse'], 300);
  assert.deepEqual(results.map((r) => r.code), ['timeout', 'timeout']);
});

test('before a start: a silent address is left out, other failures are only reported, a command is not tried', async (t) => {
  const { base, ended } = await backend(t, () => []);
  const servers = [
    http('good', `${base}/mcp`), http('wrong-token', `${base}/mcp`, 'Bearer wrong'), http('silent', `${base}/silent`),
    command('missing', {}, { command: 'no-such-program-here' }),
  ];
  // Long enough for the good one on a busy computer, where the first connection of a process takes longest.
  const tried = await tryMcpServers(servers, '[t]', 2_000);
  assert.deepEqual(tried.servers.map((s) => s.name), ['good', 'wrong-token', 'missing']);
  assert.deepEqual(tried.problems.toSorted((a, b) => a.name.localeCompare(b.name)), [
    { name: 'silent', code: 'timeout', detail: null },
    { name: 'wrong-token', code: 'unauthorized', detail: 'HTTP 401' },
  ]);
  assert.equal(ended.length, 1, 'no session stays open at the server');
  assert.deepEqual(await tryMcpServers([], '[t]'), { servers: [], problems: [] });
});

test('a command: connected, not installed, or what it said before it ended — without the values entered in AWB', async (t) => {
  const { config } = await backend(t, () => [
    command('good'),
    command('missing', {}, { command: 'no-such-program-here' }),
    command('fails', { API_KEY: 'very-secret-value', FAIL_WITH: 'login failed for very-secret-value' }),
  ]);
  const results = await checkAccountMcpServers(config, 'acc-1', ['good', 'missing', 'fails']);
  assert.deepEqual(results[0], { id: 'good', ok: true, tools: ['started_with'], code: null, detail: null });
  assert.deepEqual(results[1], { id: 'missing', ok: false, tools: [], code: 'command_not_found', detail: 'no-such-program-here' });
  assert.equal(results[2].code, 'exited');
  assert.doesNotMatch(results[2].detail, /very-secret-value/);
  assert.match(results[2].detail, /••••/);
});

test('without the account\'s definitions every server says why', async (t) => {
  const { config } = await backend(t, () => [], { status: 503 });
  assert.deepEqual(await checkAccountMcpServers(config, 'acc-1', ['a', 'b']), ['a', 'b'].map((id) => (
    { id, ok: false, tools: [], code: 'logins_unavailable', detail: 'HTTP 503' })));
});

test('mcp_check RPC: for the owning account and this host only', async (t) => {
  const { config } = await backend(t, () => [command('good')]);
  const replies = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('/rpc/')) return original(url, init);
    replies.push(JSON.parse(init.body));
    return new Response('{}');
  };
  const runner = new AgentSessionRunner({ ...config, account_id: 'owner' }, {
    getManagerId: () => 'host', store: new AgentSessionStore({ homes: {}, indexPath: '/nonexistent/index.json' }),
  });
  t.after(() => runner.stopAll());
  const rpc = { request_id: 'r1', cli: 'claude', op: 'mcp_check', manager_id: 'host', account_id: 'owner', mcp_check: { server_ids: ['good'] } };
  await runner.handle({ ...rpc, account_id: 'other' });
  await runner.handle({ ...rpc, manager_id: 'other' });
  assert.deepEqual(replies.map((r) => r.code), ['account_access_denied', 'account_access_denied']);
  await runner.handle(rpc);
  assert.deepEqual(replies.at(-1).result, { servers: [{ id: 'good', ok: true, tools: ['started_with'], code: null, detail: null }] });
});

test('the relay starts the real command with its own variables and without AWB\'s key', async () => {
  const start = stdioStart(command('tool', { TOOL_KEY: 'k', PATH_LIKE: 'a b' }, { args: [FIXTURE, '--name', 'with space', '"quoted"', '$HOME'] }));
  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StdioClientTransport({ ...start, env: { ...process.env, AWB_API_KEY: 'awb-key', AWB_URL: 'https://awb.test', OTHER: 'kept', ...start.env } }));
  try {
    const { args, env } = JSON.parse((await client.callTool({ name: 'started_with' })).content[0].text);
    assert.deepEqual(args, ['--name', 'with space', '"quoted"', '$HOME']);
    assert.deepEqual([env.TOOL_KEY, env.PATH_LIKE, env.OTHER], ['k', 'a b', 'kept']);
    assert.deepEqual(Object.keys(env).filter((name) => name.startsWith('AWB_')), []);
  } finally {
    await client.close();
  }
});

test('the relay ends with its server, and stops it when told to', { skip: process.platform === 'win32' && 'signals' }, async () => {
  const run = (start) => spawn(start.command, start.args, { env: { ...process.env, ...start.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = (child) => new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  assert.equal(await exit(run(stdioStart(command('fails', { FAIL_WITH: 'x' })))), 3);
  assert.equal(await exit(run({ command: process.execPath, args: [stdioStart(command('x')).args[0], 'NOT_SET'], env: {} })), 2);

  // A server that ignores both the end of its input and SIGTERM is killed.
  const stubborn = run(stdioStart(command('stubborn', {}, { args: ['-e', `
    process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log(process.pid);`] })));
  const pid = Number(await new Promise((resolve) => stubborn.stdout.once('data', (chunk) => resolve(String(chunk)))));
  const ended = exit(stubborn);
  stubborn.kill('SIGTERM');
  await ended;
  assert.throws(() => process.kill(pid, 0), 'the server is gone too');
});
