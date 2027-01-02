// Settings → Session MCP servers (docs/session-mcp-servers.md): what the form sends, what a check found, and the page itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { setupDom, mount, click, typeInto, assertFocused, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ConfirmProvider } from '../src/contexts/ConfirmContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { setLocale } from '../src/i18n/core.ts';
import { buildTranscript } from '../src/components/sessions/sessionTranscript.logic.ts';
import {
  draftInput, draftOf, joinCommandLine, looksLikeBareToken, mcpInputError, mcpReason, missingMcpText, newDraft, readMcpSettings, splitCommandLine, summarizeCheck,
} from '../src/components/sessionMcp.logic.ts';

// The page brings its stylesheet along; the test needs only the code.
registerHooks({ load: (url, context, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context) });
const { default: SessionMcpPage } = await import('../src/components/SessionMcpPage.tsx');

const h = React.createElement;
const repo = (path) => fs.readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const HOSTS = [
  { id: 'h1', name: 'Studio', online: true, supported: true },
  { id: 'h2', name: 'Office', online: true, supported: false },
  { id: 'h3', name: 'Attic', online: false, supported: null },
];
const server = (over = {}) => ({
  id: 's1', name: 'docs', enabled: true, host_ids: null, transport: 'http', url: 'https://docs.example.com/mcp',
  headers: [{ name: 'Authorization', value: 'Bear••••9f2c' }], command: '', args: [], env: [], unreadable: false, updated_at: '2027-01-02T00:00:00Z', ...over,
});
const answer = (host, over = {}) => ({ host_id: host.id, host: host.name, status: 'ok', tools: [], code: null, detail: '', ...over });

test('a command line survives being taken apart and put together again', () => {
  for (const words of [
    ['uv', 'run', '--script', '/home/me/tools/shelf mcp.py'],
    ['C:\\Program Files\\nodejs\\npx.cmd', '-y', '@example/mcp'],
    ['node', '-e', `console.log("it's")`],
    ['sh', '-c', 'echo "a b"'],
    ['tool', '', 'C:\\data folder\\'],
  ]) assert.deepEqual(splitCommandLine(joinCommandLine(words)), words);
  assert.deepEqual(splitCommandLine('  npx   -y "@example/mcp server"  '), ['npx', '-y', '@example/mcp server']);
  assert.deepEqual(splitCommandLine(String.raw`node "say \"hi\"" C:\tools\a.js`), ['node', 'say "hi"', String.raw`C:\tools\a.js`]);
  assert.deepEqual(splitCommandLine(''), []);
  assert.equal(splitCommandLine('npx "never closed'), null);
  assert.equal(draftInput(newDraft({ transport: 'stdio', commandLine: "npx 'never closed" })), null);
});

test('the form sends what is filled in; the login header that is only offered stays behind', () => {
  assert.deepEqual(draftInput(newDraft({ name: 'docs', url: ' https://docs.example.com/mcp ' })),
    { name: 'docs', transport: 'http', host_ids: null, url: 'https://docs.example.com/mcp', headers: [] });
  // A header somebody typed without a value goes along: the server asks for the value instead of dropping it silently.
  assert.deepEqual(draftInput(newDraft({ url: 'u', headers: [{ name: 'X-Key', value: '' }, { name: 'Authorization', value: ' Bearer abc ' }] })).headers,
    [{ name: 'X-Key', value: '' }, { name: 'Authorization', value: 'Bearer abc' }]);
  assert.deepEqual(draftInput(newDraft({ name: 'shelf', transport: 'stdio', commandLine: 'uv run a.py', env: [{ name: 'TOKEN', value: 'x' }, { name: '', value: '' }], hostIds: ['h1'] })),
    { name: 'shelf', transport: 'stdio', host_ids: ['h1'], command: 'uv', args: ['run', 'a.py'], env: [{ name: 'TOKEN', value: 'x' }] });
});

test('a saved server opens as it was, without hosts that are gone', () => {
  const draft = draftOf(server({ transport: 'stdio', url: '', headers: [], command: 'npx', args: ['-y', 'a b'], env: [{ name: 'TOKEN', value: 'abcd••••wxyz' }], host_ids: ['h1', 'gone'] }), HOSTS);
  assert.equal(draft.commandLine, 'npx -y "a b"');
  assert.deepEqual(draft.hostIds, ['h1']);
  assert.deepEqual(draftInput(draft).env, [{ name: 'TOKEN', value: 'abcd••••wxyz' }], 'a hidden value goes back as it came');
  assert.equal(draftOf(server(), HOSTS).hostIds, null);
});

test('the settings of Claude, Cursor, VS Code and OpenCode can be pasted', () => {
  const only = (text) => { const list = readMcpSettings(text); assert.equal(list.length, 1, text); return draftInput(list[0]); };
  assert.deepEqual(only('{"mcpServers":{"Book Shelf":{"type":"http","url":"https://a.example.com/mcp","headers":{"Authorization":"Bearer t"}}}}'),
    { name: 'book-shelf', transport: 'http', host_ids: null, url: 'https://a.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] });
  assert.equal(only('{"servers":{"old":{"type":"sse","url":"https://a.example.com/sse"}}}').transport, 'sse');
  const command = { name: 'files', transport: 'stdio', host_ids: null, command: 'npx', args: ['-y', 'files mcp', '/data'], env: [{ name: 'PORT', value: '1' }] };
  assert.deepEqual(only('{"mcpServers":{"files":{"command":"npx","args":["-y","files mcp","/data"],"env":{"PORT":1}}}}'), command);
  assert.deepEqual(only('{"mcp":{"files":{"type":"local","command":["npx","-y","files mcp","/data"],"environment":{"PORT":"1"}}}}'), command);
  // Only the inner part, as many guides print it, and one definition alone.
  assert.equal(only('"docs": {"url": "https://a.example.com/mcp"}').name, 'docs');
  assert.equal(only('{"url": "https://a.example.com/mcp"}').name, '');
  assert.deepEqual(readMcpSettings('{"mcpServers":{"a":{"url":"https://a.example.com"},"b":{"command":"b"}}}').map((one) => one.name), ['a', 'b']);
  for (const nothing of ['', 'claude mcp add docs https://a.example.com', '[]', '{"mcpServers":{}}', '{"theme":"dark"}']) assert.deepEqual(readMcpSettings(nothing), [], nothing);
});

test('a token without “Bearer” is pointed out, a hidden one is not', () => {
  const row = (value, name = 'authorization') => looksLikeBareToken({ name, value });
  assert.equal(row('abcdef1234567890'), true);
  assert.equal(row('Bearer abcdef1234567890'), false);
  assert.equal(row('abcd••••wxyz-long'), false);
  assert.equal(row('abcdef1234567890', 'X-Api-Key'), false);
});

test('hosts with the same reason share a line', () => {
  const [a, b, c] = HOSTS;
  const found = summarizeCheck([answer(a, { status: 'failed', code: 'unauthorized', detail: 'HTTP 401' }), answer(b, { status: 'failed', code: 'unauthorized', detail: 'HTTP 401' }), answer(c, { status: 'offline' })]);
  assert.deepEqual(found.failed, [{ hosts: ['Studio', 'Office'], reason: 'the login was refused (HTTP 401)' }]);
  assert.deepEqual(found.offline, ['Attic']);
  assert.deepEqual(summarizeCheck([answer(a, { tools: ['x', 'y'] }), answer(b, { tools: ['y'] })]).tools, ['x', 'y']);
});

// The server and the host send codes; a code without words here would show English text, or nothing useful, to everybody else.
test('every refusal of the server and every reason of a host has words of its own', () => {
  const codes = (source, pattern) => [...new Set([...source.matchAll(pattern)].map((match) => match[1]))];
  const refused = codes(repo('server/src/common/account-mcp-servers.ts') + repo('server/src/modules/session-mcp/session-mcp.service.ts'), /McpServerInputError\('([a-z_]+)'/g);
  assert.ok(refused.length > 15, `found ${refused.length}`);
  // The form cannot send these two.
  for (const code of refused.filter((one) => !['too_many', 'transport_invalid'].includes(one))) {
    assert.notEqual(mcpInputError({ code, message: 'plain text' }), 'plain text', code);
  }
  assert.equal(mcpInputError(new Error('plain text')), 'plain text');

  const given = codes(repo('agent-manager/src/lib/mcp-check.ts'), /\bcode: ([^,}]*)/g).join();
  const reasons = codes(given, /'([a-z_]+)'/g);
  assert.ok(reasons.length > 7, `found ${reasons}`);
  for (const code of [...reasons, 'not_delivered', 'sse_unsupported']) assert.notEqual(mcpReason(code), mcpReason('unknown'), code);
});

test('a session says in the reader’s language which servers did not connect', async (t) => {
  const payload = { text: 'MCP servers that did not connect when this session started: docs (the login was refused, HTTP 401).', code: 'mcp_servers_missing', servers: [{ name: 'docs', code: 'unauthorized', detail: 'HTTP 401' }, { name: 'shelf', code: 'timeout' }] };
  assert.equal(missingMcpText(payload), 'MCP servers that did not connect when this session started: docs — the login was refused (HTTP 401), shelf — no answer');
  assert.equal(missingMcpText({ text: 'other' }), null);
  t.after(() => setLocale('en', false));
  await setLocale('ko', false);
  const blocks = buildTranscript([{ id: 'e1', seq: 1, type: 'system', payload, created_at: '2027-01-02T00:00:00Z' }]);
  assert.equal(blocks[0].text, '이 세션을 시작할 때 연결되지 않은 MCP 서버: docs — 로그인이 거부됨 (HTTP 401), shelf — 응답 없음');
});

/** The page against a stand-in server that keeps what was saved. */
async function open(t, { servers = [], hosts = HOSTS, permissions = ['agent_sessions.use', 'admin.access'], stubs = {} } = {}) {
  const dom = setupDom({ url: 'http://localhost/settings/mcp-servers' });
  globalThis.localStorage = dom.window.localStorage;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  localStorage.setItem('auth_token', 'test-token');
  const state = { servers: structuredClone(servers) };
  const calls = [];
  const routes = {
    list: async () => structuredClone({ servers: state.servers, hosts }),
    create: async (input) => { const made = server({ headers: [], ...input, id: 'made' }); state.servers.push(made); return structuredClone(made); },
    update: async (id, input) => structuredClone(Object.assign(state.servers.find((one) => one.id === id), input)),
    remove: async (id) => { state.servers = state.servers.filter((one) => one.id !== id); return { ok: true }; },
    check: async () => ({ hosts: [answer(hosts[0], { tools: ['search', 'read'] })] }),
    ...stubs,
  };
  t.mock.method(api, 'getMe', async () => ({ id: 'u1', name: 'Tester', status: 'active', resolved_permissions: permissions, accounts: [{ id: 'acc', name: 'Own' }] }));
  t.mock.method(api, 'sessionMcp', (accountId) => Object.fromEntries(Object.entries(routes).map(([name, run]) => [name, async (...args) => { calls.push([name, ...args]); assert.equal(accountId, 'acc'); return run(...args); }])));
  const view = mount(h(MemoryRouter, {}, h(ToastProvider, null, h(ConfirmProvider, null, h(AuthProvider, null, h(SessionMcpPage))))));
  t.after(() => { view.unmount(); dom.cleanup(); });
  const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
  await settle();
  const named = (selector, name) => [...document.querySelectorAll(selector)].filter((one) => (one.getAttribute('aria-label') ?? one.textContent).trim() === name);
  const field = (label) => {
    const own = [...document.querySelectorAll('form label')].find((one) => one.firstChild.textContent.trim() === label)?.querySelector('input, select, textarea') ?? named('form input', label)[0];
    assert.ok(own, `no field named "${label}"`);
    return own;
  };
  return {
    calls, settle, field,
    text: () => document.body.textContent,
    writes: () => calls.filter(([name]) => !['list', 'check'].includes(name)),
    checks: () => calls.filter(([name]) => name === 'check').map(([, id]) => id),
    type: (label, value) => typeInto(field(label), value),
    choose: (label, value) => { const select = field(label); act(() => { select.value = value; select.dispatchEvent(new window.Event('change', { bubbles: true })); }); },
    press: async (name, selector = 'button') => { const one = named(selector, name).at(-1); assert.ok(one, `no ${selector} named "${name}"`); assert.equal(one.disabled ?? false, false, `"${name}" is locked`); click(one); await settle(); },
  };
}

test('opening the page shows what each host gets when it connects', async (t) => {
  const page = await open(t, {
    servers: [server(), server({ id: 's2', name: 'old', enabled: false }), server({ id: 's3', name: 'broken', unreadable: true })],
    stubs: { check: async () => ({ hosts: [answer(HOSTS[0], { tools: ['search', 'read'] }), answer(HOSTS[1], { status: 'update_needed' }), answer(HOSTS[2], { status: 'offline' })] }) },
  });
  assert.deepEqual(page.checks(), ['s1'], 'a server that is off or cannot be read is not tried');
  assert.match(page.text(), /Works on StudioOffice: Agent Manager has to be updated first\. Host managementOffline now: AtticTools \(2\)search, read/);
  assert.match(page.text(), /Off\. No session gets it\./);
  assert.match(page.text(), /AWB can no longer read this entry\./);
  assert.deepEqual(page.writes(), []);
});

test('adding a server sends the form, tries it and says from when it counts', async (t) => {
  const page = await open(t);
  assert.match(page.text(), /No MCP server yet\./);
  await page.press('Add an MCP server');
  assertFocused(page.field('Name'), 'typing can start at once');
  page.type('Name', 'docs');
  page.type('Server address', 'https://docs.example.com/mcp');
  page.type('Authorization: value', 'abcdef1234567890');
  assert.match(page.text(), /Most servers want “Bearer ”/);
  page.type('Authorization: value', 'Bearer abcdef1234567890');
  assert.doesNotMatch(page.text(), /Most servers want “Bearer ”/);
  await page.press('Save');
  assert.deepEqual(page.writes(), [['create', { name: 'docs', transport: 'http', host_ids: null, url: 'https://docs.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer abcdef1234567890' }] }]]);
  assert.deepEqual(page.checks(), ['made']);
  assert.match(page.text(), /Saved\. New sessions start with it/);
  assert.match(page.text(), /Works on Studio/);
  assert.equal(document.querySelectorAll('form').length, 0, 'the form closes');
});

test('a refusal stays in the form, in words, and nothing typed is lost', async (t) => {
  const page = await open(t, { stubs: { create: async () => { throw Object.assign(new Error('There is already an MCP server named docs.'), { code: 'name_taken', body: {} }); } } });
  await page.press('Add an MCP server');
  page.type('Name', 'docs');
  page.choose('Connection type', 'stdio');
  page.type('Command', 'npx "@example/mcp');
  await page.press('Save');
  assert.match(page.text(), /A quote in the command is not closed\./);
  assert.deepEqual(page.writes(), []);
  page.type('Command', 'npx @example/mcp');
  await page.press('Save');
  assert.match(page.text(), /There is already an MCP server with this name\./);
  assert.equal(page.field('Command').value, 'npx @example/mcp');
  assert.deepEqual(page.checks(), []);
});

test('pasted settings fill the form in', async (t) => {
  const page = await open(t);
  await page.press('Add an MCP server');
  await page.press('Paste settings (JSON)');
  page.type('The JSON from the server’s guide', 'not json');
  assert.match(page.text(), /No MCP server was found in this text\./);
  page.type('The JSON from the server’s guide', '{"mcpServers":{"shelf":{"command":"uv","args":["run","shelf.py"],"env":{"TOKEN":"x"}},"docs":{"url":"https://docs.example.com/mcp"}}}');
  assert.match(page.text(), /Filled in shelf\. Add the others one by one: docs/);
  assertFocused(page.field('Name'), 'the text field is gone; the focus moves on');
  assert.equal(page.field('Command').value, 'uv run shelf.py');
  await page.press('Only the chosen ones', 'label');
  await page.press('Studio', 'label');
  await page.press('Save');
  assert.deepEqual(page.writes(), [['create', { name: 'shelf', transport: 'stdio', host_ids: ['h1'], command: 'uv', args: ['run', 'shelf.py'], env: [{ name: 'TOKEN', value: 'x' }] }]]);
  assert.match(page.text(), /Only on Studio/);
});

test('switching off and removing say what happens and send only that', async (t) => {
  const page = await open(t, { servers: [server()] });
  await page.press('Use docs', 'input');
  assert.deepEqual(page.writes(), [['update', 's1', { enabled: false }]]);
  assert.match(page.text(), /Off\. No session gets it\./);
  await page.press('More actions for docs');
  await page.press('🗑Remove', '[role="menuitem"]');
  assert.match(page.text(), /Remove docs\?Sessions that start from now on will not have it\./);
  assert.equal(page.writes().length, 1, 'not before the answer');
  await page.press('Remove', '[role="dialog"] button');
  assert.deepEqual(page.writes().at(-1), ['remove', 's1']);
  assert.match(page.text(), /No MCP server yet\./);
});

test('a slow answer about the old address does not replace the newer one', async (t) => {
  const waiting = [];
  const page = await open(t, { servers: [server()], stubs: { check: () => new Promise((resolve) => waiting.push(resolve)) } });
  assert.match(page.text(), /Connecting from your hosts…/);
  await page.press('Edit');
  await page.press('Save');
  assert.equal(waiting.length, 2);
  waiting[1]({ hosts: [answer(HOSTS[0])] });
  await page.settle();
  waiting[0]({ hosts: [answer(HOSTS[0], { status: 'failed', code: 'timeout' })] });
  await page.settle();
  assert.match(page.text(), /Works on Studio/);
  assert.doesNotMatch(page.text(), /no answer/);
});

test('without the session permission the page explains itself and asks the server for nothing', async (t) => {
  const page = await open(t, { permissions: [] });
  assert.match(page.text(), /You need permission to use Agent Sessions for this page\./);
  assert.deepEqual(page.calls, []);
});
