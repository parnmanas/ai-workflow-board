// Runtime Host sudo passwords in the password manager (docs/site-access-security.md).
//
// What this file protects:
//   1. A host has one saved password, only its owner sees or changes it, and the
//      list never carries it.
//   2. An agent's root command runs at once only on a host the owner allowed. The
//      agent never gets the password, and the whole command line is recorded
//      before the password leaves.
//   3. Without that permission nothing runs until the owner approves, with a typed
//      password or the saved one.
//   4. A password sudo refused is not tried again until the owner changes it.
//
// The Runtime Host manager is played over HTTP, exactly as the real one calls in.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, exitAfterTests } from './helpers/boot.mjs';
import { ApiKeyService } from '../dist/services/api-key.service.js';
import { activityEvents } from '../dist/services/activity.service.js';
import { sudoStateOf } from '../dist/modules/agent-manager/host-sudo.service.js';
import { clipOutput, MAX_OUTPUT_CHARS } from '../dist/modules/agent-manager/privileged-command.service.js';

process.env.ENCRYPTION_KEY = 'synthetic-host-sudo-key';
// The manager and agent endpoints are checked with real keys.
process.env.AGENT_DEV_MODE = 'false';

const PASSWORD = 'Fixture-Sudo-1';
// What sudo-rs 0.2.13 (Ubuntu 26.04) prints for a wrong password. Managers up to
// 1.6.402 report it as a failed command.
const RUST_REFUSAL = '\nsudo: Authentication failed, try again.\n\nsudo: Authentication required but not attempted\n';

test('what sudo says about a password is told apart from what the command prints', () => {
  const failed = (output, failure = 'command_failed') => ({ ok: false, output, failure });
  assert.equal(sudoStateOf({ ok: true, output: '', failure: null }), 'ok');
  assert.equal(sudoStateOf(failed(RUST_REFUSAL)), 'bad_password');
  assert.equal(sudoStateOf(failed('Sorry, try again.\n\nsudo: no password was provided\nsudo: 1 incorrect password attempt', 'bad_password')), 'bad_password');
  assert.equal(sudoStateOf(failed("sudo: I'm sorry parn. I'm afraid I can't do that")), 'not_permitted');
  assert.equal(sudoStateOf(failed("Sorry, user parn is not allowed to execute '/usr/bin/true' as root on box.", 'not_permitted')), 'not_permitted');
  assert.equal(sudoStateOf(failed('', 'no_sudo')), 'no_sudo');
  assert.equal(sudoStateOf(failed('', 'timeout')), null);
  // A root command that reads an authentication log prints the same words.
  assert.equal(sudoStateOf(failed('Dec 29 sshd[1]: pam_unix(sshd:auth): authentication failure\nsudo: 1 incorrect password attempt', 'bad_password')), null);
  assert.equal(sudoStateOf(failed("sudo: 'no-such-command': command not found")), null);
  // The owner's check runs `true`, so whatever is printed is sudo's, in any language.
  assert.equal(sudoStateOf(failed('sudo: 잘못된 암호 입력 시도 1번', 'bad_password'), true), 'bad_password');
  assert.equal(sudoStateOf(failed('sudo: something new'), true), null);
});

test('a long output keeps its start and its end', () => {
  assert.equal(clipOutput('short'), 'short');
  const clipped = clipOutput('first line\n' + 'x'.repeat(MAX_OUTPUT_CHARS * 2) + '\nE: the reason it failed');
  assert.ok(clipped.length <= MAX_OUTPUT_CHARS);
  assert.match(clipped, /^first line/);
  assert.match(clipped, /characters left out[^\n]*\n[^]*E: the reason it failed$/);
});

test('root commands run with a host’s saved sudo password only where the owner allowed agents', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => app.close());
  const ds = app.get(modules.getDataSourceToken()), auth = app.get(modules.AuthService), keys = app.get(ApiKeyService);
  const base = 'http://127.0.0.1:' + port;
  const save = (entity, values) => ds.getRepository(entity).save(ds.getRepository(entity).create(values));
  const personal = async name => {
    const user = await save('User', { name, email: name + '@example.test', status: 'active', role: 'admin' });
    const account = await save('Account', { name, kind: 'personal', owner_user_id: user.id });
    return { user, account, token: auth.createSession(user.id) };
  };
  const alice = await personal('sudo-owner'), bob = await personal('sudo-stranger');
  const makeHost = async (account, name) => {
    const host = await save('RuntimeHost', { name, hostname: name + '.local', account_id: account.id, is_active: 1 });
    const key = async (label, scope) => (await keys.createApiKey({ name: label, host_id: host.id, account_id: account.id, scope })).raw_key;
    return { id: host.id, name, manager: await key('manager', 'full'), agent: await key('runtime:Claude Code:rt-0123456789abcdef', 'full'),
      reader: await key('runtime:Reader:rt-00000000000000aa', 'read'), other: await key('runtime:Codex:rt-fedcba9876543210', 'full') };
  };
  const desk = await makeHost(alice.account, 'desk'), nas = await makeHost(alice.account, 'nas'), foreign = await makeHost(bob.account, 'foreign');

  const http = async (method, path, { token = alice.token, account = alice.account.id, key, data } = {}) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json',
      ...(key ? { 'X-Agent-Key': key } : { Authorization: 'Bearer ' + token, 'X-Account-Id': account }) },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  };
  const vault = (path = '', data, who) => http(data === undefined ? 'GET' : 'POST', '/api/site-access/vault' + path, { data, ...who });
  const admin = (method, path, data, who) => http(method, '/api/admin/agent-manager/' + path, { data, ...who });
  const listed = async id => (await vault()).body.logins.find(row => row.host === id);
  const activity = async () => (await vault('/logs')).body.entries;

  const beat = (host, agent_sessions = []) => http('POST', '/api/agent/instance-heartbeat', { key: host.manager, data: {
    instance_id: 'instance-' + host.name, agent_id: host.id, host_id: host.id, mode: 'manager', hostname: host.name + '.local', platform: 'linux',
    plugin_version: '1.6.402', cli: 'mixed', cli_adapters: ['claude'], pid: 1, started_at: new Date().toISOString(), agent_sessions } });
  assert.equal((await beat(desk)).status, 201);

  // The manager: takes the exact argv and the one-time password, then answers with `answer`.
  const runs = [];
  let answer = () => ({ ok: true, output: '', failure: null });
  const onCommand = async event => {
    if (event.command !== 'run_privileged_command') return;
    const host = [desk, nas].find(h => event.instance_id === 'instance-' + h.name);
    const { request_id, sudo_ticket } = event.args;
    assert.deepEqual(Object.keys(event.args).sort(), ['request_id', 'sudo_ticket']);
    const argv = (await http('GET', `/api/agent/privileged-command/${request_id}?instance_id=${event.instance_id}`, { key: host.manager })).body;
    const { password } = (await http('GET', '/api/agent/sudo-ticket/' + sudo_ticket, { key: host.manager })).body;
    const run = { host: host.name, line: [argv.command, ...argv.args].join(' '), password };
    runs.push(run);
    await http('POST', `/api/agent/privileged-command/${request_id}/result`, { key: host.manager, data: { instance_id: event.instance_id, ...answer(run) } });
  };
  activityEvents.on('agent_manager_command', onCommand);
  t.after(() => activityEvents.off('agent_manager_command', onCommand));

  // An agent of a host, over MCP: a CLI the manager runs, or with `session` a native AWB session.
  const connect = async (key, session) => {
    let id, sequence = 0;
    const rpc = async (method, params) => {
      const res = await fetch(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream', ...(session ? { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': session }
          : { 'X-AWB-Client-Type': 'managed-subagent' }), ...(id ? { 'mcp-session-id': id } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }) });
      id = res.headers.get('mcp-session-id') ?? id;
      const body = await res.text(), line = body.split('\n').find(line => line.startsWith('data: '));
      return JSON.parse(line ? line.slice(6) : body).result;
    };
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: { experimental: { 'awb/schemaVersion': { version: 2 } } }, clientInfo: { name: 'agent', version: '1' } });
    return async (name, args) => {
      const result = await rpc('tools/call', { name, arguments: args });
      return { error: !!result.isError, body: JSON.parse(result.content[0].text), text: result.content[0].text };
    };
  };
  const agent = await connect(desk.agent);
  const root = (call = agent, line = 'apt-get install -y ripgrep') =>
    call('request_privileged_command', { command: line.split(' ')[0], args: line.split(' ').slice(1), reason: 'ripgrep is needed' });
  const entry = (host, password = PASSWORD, username = 'parn') => ({ id: host.id, kind: 'host', username, password });

  // ── Nothing saved: the request waits for the owner ────────────────────────
  let asked = await root();
  assert.equal(asked.body.status, 'pending', asked.text);
  assert.match(asked.body.awaiting, /No sudo password is saved for this host/);
  let waiting = (await admin('GET', 'privileged-commands')).body;
  assert.deepEqual(waiting.map(r => [r.agent_name, r.session_id, r.host_id, r.saved_password]), [['Claude Code', null, desk.id, false]]);
  assert.equal(runs.length, 0);
  // Nobody else sees it or can use a saved password for it.
  assert.deepEqual((await admin('GET', 'privileged-commands', undefined, { token: bob.token, account: bob.account.id })).body, []);
  assert.equal((await admin('POST', `privileged-commands/${asked.body.request_id}/approve`, { use_saved_password: true })).status, 404);
  assert.equal((await admin('GET', 'privileged-commands')).body.length, 1, 'a refused approval leaves the request waiting');

  // ── Saving: one per host, of this account, with the hosts that may use it ─
  assert.equal((await vault('/logins', { entries: [entry(foreign)] })).status, 404);
  assert.equal((await vault('/logins', { entries: [entry({ id: randomUUID() })] })).status, 404);
  assert.equal((await vault('/logins', { entries: [entry(desk, 'two\nlines')] })).status, 400);
  assert.equal((await vault('/logins', { entries: [entry(desk)], hostIds: [foreign.id] })).status, 404);
  const site = { id: randomUUID(), kind: 'website', origin: 'https://site.test', username: 'u', password: 'p' };
  assert.equal((await vault('/logins', { entries: [site], hostIds: [desk.id] })).status, 400);
  assert.equal((await vault()).body.logins.length, 0, 'a refused save stores nothing');
  assert.deepEqual((await vault('/logins', { entries: [entry(desk)] })).body, { added: 1, skipped: 0 });
  assert.deepEqual((await vault('/logins', { entries: [entry(desk, 'another')], hostIds: [desk.id] })).body, { added: 0, skipped: 1 });
  let view = await vault();
  assert.ok(!view.text.includes(PASSWORD) && !view.text.includes('another'));
  assert.deepEqual(view.body.hosts.map(h => [h.name, h.platform]), [['desk', 'linux'], ['nas', null]]);
  let row = await listed(desk.id);
  assert.deepEqual({ kind: row.kind, name: row.name, username: row.username, hostIds: row.hostIds, otp: row.otp, sudo: row.sudo },
    { kind: 'host', name: 'desk', username: 'parn', hostIds: [], otp: false, sudo: null });
  assert.equal((await vault('', undefined, { token: bob.token, account: bob.account.id })).body.logins.length, 0);

  // ── Saved for the owner only: the owner approves with it, nothing typed ───
  asked = await root(await connect(desk.other), 'systemctl restart nginx');
  assert.match(asked.body.awaiting, /has not allowed agents on this host/);
  waiting = (await admin('GET', 'privileged-commands')).body;
  assert.deepEqual(waiting.map(r => r.saved_password), [true, true]);
  assert.ok(waiting.every(r => !('saved_login' in r)));
  assert.deepEqual((await admin('GET', 'saved-sudo-hosts')).body, { host_ids: [desk.id] });
  assert.equal((await admin('POST', `privileged-commands/${asked.body.request_id}/approve`, { use_saved_password: true },
    { token: bob.token, account: bob.account.id })).status, 403);
  const approved = await admin('POST', `privileged-commands/${asked.body.request_id}/approve`, { use_saved_password: true });
  assert.equal(approved.status, 202, approved.text);
  assert.ok(!approved.text.includes(PASSWORD));
  const other = await connect(desk.other);
  const result = await other('get_privileged_command_result', { request_id: asked.body.request_id });
  assert.deepEqual([result.body.status, result.body.ok], ['done', true]);
  assert.deepEqual(runs.pop(), { host: 'desk', line: 'systemctl restart nginx', password: PASSWORD });
  assert.equal((await agent('get_privileged_command_result', { request_id: asked.body.request_id })).error, true, 'only the agent that asked reads the result');
  let [last] = await activity();
  assert.deepEqual([last.actor, last.action, last.fields, last.host.name, last.command], ['owner', 'sudo', ['password'], 'desk', 'systemctl restart nginx']);

  // ── Allowed: the command runs at once and the answer comes back ───────────
  row = await listed(desk.id);
  assert.equal(row.sudo, 'ok', 'a command that ran proves the password');
  assert.equal((await vault(`/logins/${row.id}/host`, { revision: row.revision, hostIds: [desk.id] })).status, 201);
  answer = run => ({ ok: true, output: `done ${run.password}\n`, failure: null });
  asked = await root();
  assert.deepEqual({ status: asked.body.status, ok: asked.body.ok, output: asked.body.output, host: asked.body.host },
    { status: 'done', ok: true, output: 'done ***\n', host: 'desk.local' });
  assert.ok(!asked.text.includes(PASSWORD), 'the password never reaches the agent, even if the command printed it');
  assert.deepEqual(runs.pop(), { host: 'desk', line: 'apt-get install -y ripgrep', password: PASSWORD });
  [last] = await activity();
  assert.deepEqual([last.actor, last.action, last.host.name, last.agent, last.session_id, last.command, last.detail, last.request_id],
    ['agent', 'sudo', 'desk', 'Claude Code', null, 'apt-get install -y ripgrep', 'ripgrep is needed', asked.body.request_id]);
  const script = "systemctl restart nginx &&\necho 'it'";
  await agent('request_privileged_command', { command: 'bash', args: ['-c', script], reason: 'nginx' });
  assert.equal((await activity())[0].command, `bash -c 'systemctl restart nginx &&\necho '\\''it'\\'''`, 'a script is recorded as the one argument it is');
  await agent('request_privileged_command', { command: 'echo', args: ['x'.repeat(5000)], reason: 'long' });
  assert.match((await activity())[0].command, /^echo x{3995}… \(\+1005\)$/, 'a cut command says so');
  runs.length = 0;

  // A native AWB session comes in with the manager's key and, when it is new, a stand-in for its id.
  await beat(desk, [{ cli: 'claude', session_id: 'session-1', status: 'busy', mcp_session_ref: 'pending-1' }]);
  const native = await connect(desk.manager, 'pending-1');
  assert.equal((await root(native)).body.status, 'done');
  [last] = await activity();
  assert.deepEqual([last.host.name, last.agent, last.cli, last.session_id], ['desk', null, 'claude', 'session-1']);
  runs.length = 0;

  // A read-only key and a key of another host never use it by themselves.
  assert.equal((await root(await connect(desk.reader))).body.status, 'pending');
  assert.equal((await beat(nas)).status, 201);
  assert.match((await root(await connect(nas.agent))).body.awaiting, /No sudo password is saved for this host/);
  assert.equal(runs.length, 0);

  // ── Another host may get the password itself, to sign in there ────────────
  row = await listed(desk.id);
  await vault(`/logins/${row.id}/host`, { revision: row.revision, hostIds: [desk.id, nas.id] });
  const env = 'PERSONAL_VAULT_' + row.id.replaceAll('-', '').toUpperCase();
  const here = (await agent('site_action', { mode: 'logins' })).body, there = (await (await connect(nas.agent))('site_action', { mode: 'logins' })).body;
  assert.deepEqual(here.map(l => [l.kind, l.name, l.target, l.this_host, l.env]), [['host', 'desk', 'desk.local', true, { username: env + '_USERNAME', password: env + '_PASSWORD' }]]);
  assert.match(here[0].use, /request_privileged_command/);
  assert.equal(there[0].this_host, false);
  assert.match(there[0].use, /sudo -S/);
  assert.ok(!('otp_propose_command' in here[0]));
  const issued = await http('POST', '/api/agent-manager/vault/logins', { key: nas.agent, data: { logins: [row.id] } });
  assert.deepEqual(issued.body.env, { [env + '_USERNAME']: 'parn', [env + '_PASSWORD']: PASSWORD });
  assert.equal((await http('POST', '/api/agent-manager/vault/otp-proposals', { key: desk.agent,
    data: { login: row.id, totp: { secret: 'JBSWY3DPEHPK3PXP' } } })).body.reason, 'no_otp_field');

  // ── A refused password is reported as such and not tried again ────────────
  answer = () => ({ ok: false, output: RUST_REFUSAL, failure: 'command_failed' });
  asked = await root();
  assert.deepEqual([asked.body.status, asked.body.ok, asked.body.failure], ['done', false, 'bad_password']);
  runs.length = 0;
  assert.equal((await listed(desk.id)).sudo, 'bad_password');
  assert.deepEqual((await activity()).slice(0, 2).map(e => [e.actor, e.action, e.host?.name]), [['system', 'sudo_rejected', 'desk'], ['agent', 'sudo', 'desk']]);
  asked = await root();
  assert.equal(asked.body.status, 'pending');
  assert.match(asked.body.awaiting, /refused the saved password/);
  assert.deepEqual((await admin('GET', 'saved-sudo-hosts')).body, { host_ids: [] });
  assert.equal((await admin('POST', `privileged-commands/${asked.body.request_id}/approve`, { use_saved_password: true })).status, 404);
  assert.equal(runs.length, 0);
  await admin('POST', `privileged-commands/${asked.body.request_id}/deny`);

  // ── The owner corrects it: access is kept, and agents use the new one ─────
  row = await listed(desk.id);
  const edit = data => vault(`/logins/${row.id}/edit`, { revision: row.revision, entry: data });
  assert.equal((await edit({ ...site, id: row.id })).status, 400, 'a host password stays one');
  assert.equal((await edit({ id: nas.id, kind: 'host', username: 'parn', password: 'Fixture-Sudo-2' })).status, 201);
  assert.equal(await listed(nas.id), undefined, 'and stays with its host');
  row = await listed(desk.id);
  assert.deepEqual([row.sudo, row.hostIds.length], [null, 2]);
  // Words of a refusal inside a log the command printed are not a refusal.
  answer = () => ({ ok: false, output: 'sshd[1]: authentication failure\n', failure: 'bad_password' });
  asked = await root(agent, 'journalctl -u ssh');
  assert.equal(asked.body.failure, 'command_failed');
  assert.equal((await listed(desk.id)).sudo, null);
  assert.equal(runs.pop().password, 'Fixture-Sudo-2');

  // ── The owner's check ─────────────────────────────────────────────────────
  const check = async (login, revision = login.revision) => vault(`/logins/${login.id}/check-sudo`, { revision });
  answer = () => ({ ok: true, output: '', failure: null });
  row = await listed(desk.id);
  assert.deepEqual((await check(row)).body, { status: 'ok' });
  assert.equal(runs.pop().line, 'true');
  assert.equal((await activity())[0].action, 'sudo_check');
  assert.equal((await admin('GET', 'privileged-commands')).body.some(r => r.command === 'true'), false, 'a check is not a request to approve');
  row = await listed(desk.id);
  assert.equal(row.sudo, 'ok');
  assert.ok(row.sudoCheckedAt);
  assert.equal((await check(row, randomUUID())).status, 409);
  answer = () => ({ ok: false, output: 'Sorry, try again.\n\nsudo: no password was provided\nsudo: 1 incorrect password attempt', failure: 'bad_password' });
  assert.deepEqual((await check(row)).body, { status: 'bad_password' });
  answer = () => ({ ok: false, output: '', failure: 'no_sudo' });
  await vault('/logins', { entries: [entry(nas)], hostIds: [nas.id] });
  assert.deepEqual((await check(await listed(nas.id))).body, { status: 'no_sudo' });
  await vault('/logins', { entries: [site] });
  const website = (await vault()).body.logins.find(l => l.kind === 'website');
  assert.equal((await check(website)).status, 400);
  // A host whose manager is not connected: nothing is sent and nothing recorded.
  const away = await makeHost(alice.account, 'away');
  await vault('/logins', { entries: [entry(away)], hostIds: [away.id] });
  const before = (await activity()).length;
  assert.deepEqual((await check(await listed(away.id))).body, { status: 'offline' });
  assert.equal((await activity()).length, before);

  // ── The owner's own root step (a CLI update) can use it too ───────────────
  row = await listed(desk.id);
  await vault(`/logins/${row.id}/edit`, { revision: row.revision, entry: entry(desk) });
  const scope = { kind: 'cli_update', cli: 'claude', bin: '/usr/local/bin/claude' };
  const ticket = await admin('POST', 'instances/instance-desk/sudo-ticket', { use_saved_password: true, scope });
  assert.equal(ticket.status, 201, ticket.text);
  assert.ok(!ticket.text.includes(PASSWORD));
  assert.deepEqual((await http('GET', '/api/agent/sudo-ticket/' + ticket.body.ticket_id, { key: desk.manager })).body, { password: PASSWORD, scope });
  [last] = await activity();
  assert.deepEqual([last.actor, last.action, last.command], ['owner', 'sudo', 'update /usr/local/bin/claude']);
  assert.equal((await admin('POST', 'instances/instance-desk/sudo-ticket', { scope })).status, 400);
  // An agent's command never runs on this route: it would be recorded without its command line.
  assert.equal((await admin('POST', 'instances/instance-desk/sudo-ticket', { use_saved_password: true,
    scope: { kind: 'privileged_command', request_id: randomUUID() } })).status, 400);

  // ── Taking access back stops the next command ─────────────────────────────
  row = await listed(desk.id);
  await vault(`/logins/${row.id}/host`, { revision: row.revision, hostIds: [] });
  runs.length = 0;
  assert.equal((await root()).body.status, 'pending');
  assert.equal(runs.length, 0);
  // The owner sees which session asks: its id and CLI to open it, and its title once the host has told it.
  const asking = async () => (await admin('GET', 'privileged-commands')).body.filter(r => r.session_id).map(r => [r.agent_name, r.cli, r.session_id]);
  await root(native);
  assert.deepEqual(await asking(), [['', 'claude', 'session-1']]);
  await http('POST', `/api/agent/sessions/${desk.id}/claude/session-1/events`, { key: desk.manager, data: { manager_id: desk.id, events: [], state: { status: 'busy', title: 'Set up nginx' } } });
  await root(native);
  assert.deepEqual((await asking()).at(-1), ['Set up nginx', 'claude', 'session-1']);
  // Removing the host keeps the entry for the owner to delete, without its name lost to agents.
  await ds.getRepository('RuntimeHost').update(desk.id, { is_active: 0 });
  row = await listed(desk.id);
  assert.equal(row.name, 'desk');
  assert.equal((await vault(`/logins/${row.id}/remove`, { revision: row.revision })).status, 201);
  assert.equal(await listed(desk.id), undefined);
});

exitAfterTests();
