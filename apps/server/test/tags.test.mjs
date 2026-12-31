// docs/tags.md — the same tags on projects, Hosts, actions, schedules, resources, QA and memos: how they are stored, who may change them,
// and the list of words that are in use already.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';

const { normalizeTags, storedTags } = await import('../dist/common/tags.js');
const ticketRule = await import('../dist/modules/tickets/ticket.service.js');

test('a tag is stored without its #, once whatever the case, and tickets keep theirs as typed', () => {
  const stored = input => JSON.parse(storedTags(input));
  assert.deepEqual(stored(['#Game', ' game ', 'AWB  Dev', '##ops', '', null, '#']), ['Game', 'AWB Dev', 'ops']);
  assert.deepEqual(stored(undefined), []);
  assert.deepEqual(stored('a, #b'), ['a', 'b']);
  assert.equal(stored(Array.from({ length: 50 }, (_, i) => `t${i}`)).length, 30);
  assert.equal(stored(['x'.repeat(90)])[0].length, 60);
  assert.deepEqual(normalizeTags(['#release']), ['#release']);
  assert.equal(ticketRule.normalizeTags, normalizeTags, 'one rule');
});

describe('Tags', { timeout: 180_000 }, () => {
  let app, ds, modules, base, owner, other, account, foreign, host, foreignHost, me;
  const clients = [];

  const as = (user, accountId) => {
    const token = app.get(modules.AuthService).createSession(user.id);
    return async (method, path, body) => {
      const response = await fetch(`${base}/api${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'X-Account-Id': accountId, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
  };
  const ok = async (answer, status = 200) => {
    const { status: got, body } = await answer;
    assert.equal(got, status, JSON.stringify(body));
    return body;
  };
  const mcp = key => {
    const client = new McpClient({ baseUrl: base, apiKey: key });
    clients.push(client);
    return client;
  };
  const tool = async (client, name, args) => {
    const value = await client.callTool(name, args);
    assert.ok(value && !value.isError, `${name} ${JSON.stringify(value)}`);
    return value;
  };
  const runtime = () => ({ manager_agent_id: host.id, cli: 'codex', working_dir: '/tmp/work', runtime_config: { strategy: 'single', permission_mode: 'strict' } });

  before(async () => {
    const booted = await bootApp({ port: 0 });
    ({ app, modules } = booted);
    base = `http://127.0.0.1:${booted.port}`;
    ds = app.get(modules.getDataSourceToken());
    owner = await createUser(app, modules.getDataSourceToken, { name: 'tag-owner', role: 'admin' });
    other = await createUser(app, modules.getDataSourceToken, { name: 'tag-other', role: 'admin' });
    account = await createAccount(app, modules.getDataSourceToken, 'tag-mine', { ownerUserId: owner.id });
    foreign = await createAccount(app, modules.getDataSourceToken, 'tag-theirs', { ownerUserId: other.id });
    host = await createAgent(app, modules.getDataSourceToken, account.id, { type: 'manager', name: 'desk' });
    foreignHost = await createAgent(app, modules.getDataSourceToken, foreign.id, { type: 'manager' });
    me = as(owner, account.id);
    for (const row of [host, foreignHost]) {
      const beat = await fetch(`${base}/api/agent/instance-heartbeat`, {
        method: 'POST', headers: { 'X-Agent-Key': runtimeHostKeyForAgent(row.id), 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance_id: `inst-${row.id}`, agent_id: row.id, host_id: row.id, mode: 'manager', hostname: 'desk.local', cli_adapters: ['codex'] }),
      });
      assert.equal(beat.status, 201, await beat.text());
    }
  });
  after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await closeTestApp(app);
  });

  test('a project takes tags when it is made and later, and leaves them alone when something else is saved', async () => {
    const plain = await ok(me('POST', '/projects', { name: 'plain' }), 201);
    assert.deepEqual(plain.tags, []);
    const made = await ok(me('POST', '/projects', { name: 'tagged', tags: ['#Game', 'game', 'steam'] }), 201);
    assert.deepEqual(made.tags, ['Game', 'steam']);
    assert.deepEqual((await ok(me('PATCH', `/projects/${made.id}`, { description: 'x' }))).tags, ['Game', 'steam']);
    assert.deepEqual((await ok(me('PATCH', `/projects/${made.id}`, { tags: ['web'] }))).tags, ['web']);
    const listed = await ok(me('GET', '/projects'));
    assert.deepEqual(Object.fromEntries((listed.projects ?? listed).map(row => [row.name, row.tags])), { plain: [], tagged: ['web'] });
    assert.equal((await as(other, foreign.id)('PATCH', `/projects/${made.id}`, { tags: ['mine'] })).status, 403);
  });

  test('a Host takes tags apart from its name, and nobody else\'s Host does', async () => {
    const at = `/admin/agent-manager/hosts/${host.id}`;
    assert.deepEqual(await ok(me('PATCH', at, { tags: ['#gpu', 'home'] })), { id: host.id, tags: ['gpu', 'home'] });
    assert.deepEqual(await ok(me('PATCH', at, { name: ' Desk ' })), { id: host.id, name: 'Desk' });
    const shown = await ok(me('GET', '/admin/agent-manager/instances'));
    assert.deepEqual(shown.map(row => [row.agent_name, row.tags]), [['Desk', ['gpu', 'home']]]);
    for (const body of [{}, { tags: 'gpu' }, { tags: null }, { tags: ['x'], hostname: 'other' }, { name: '', tags: ['x'] }]) {
      assert.equal((await me('PATCH', at, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await me('PATCH', `/admin/agent-manager/hosts/${foreignHost.id}`, { tags: ['x'] })).status, 403);
    const row = await ds.getRepository('RuntimeHost').findOneByOrFail({ id: host.id });
    assert.deepEqual([row.name, JSON.parse(row.tags), row.hostname, row.account_id], ['Desk', ['gpu', 'home'], 'fixture', account.id]);
    assert.deepEqual(await ok(me('PATCH', at, { tags: [] })), { id: host.id, tags: [] });
  });

  test('actions and resources take tags the same way', async () => {
    const action = await ok(me('POST', '/actions', { account_id: account.id, name: 'Deploy', prompt: 'go', target_runtimes: [runtime()], tags: ['#ops'] }), 201);
    assert.deepEqual(action.tags, ['ops']);
    assert.deepEqual((await ok(me('PATCH', `/actions/${action.id}`, { account_id: account.id, name: 'Deploy it' }))).tags, ['ops']);
    assert.deepEqual((await ok(me('PATCH', `/actions/${action.id}`, { account_id: account.id, tags: ['ops', 'web'] }))).tags, ['ops', 'web']);
    assert.deepEqual((await ok(me('GET', `/actions?account_id=${account.id}`))).map(row => row.tags), [['ops', 'web']]);

    const resource = await ok(me('POST', '/resources', { account_id: account.id, name: 'Guide', type: 'document', tags: ['#docs', 'DOCS'] }), 201);
    assert.deepEqual(resource.tags, ['docs']);
    assert.deepEqual((await ok(me('PATCH', `/resources/${resource.id}`, { account_id: account.id, tags: ['docs', '#ops'] }))).tags, ['docs', 'ops']);
  });

  test('QA scenarios, security profiles and memos follow the same rule', async () => {
    const typed = ['#Smoke', ' smoke ', 'x'.repeat(60)];
    const kept = ['Smoke', 'x'.repeat(60)];
    const scenario = await ok(me('POST', '/qa/scenarios', { account_id: account.id, name: 'Sign in', steps: [], target_runtime: runtime(), tags: typed }), 201);
    assert.deepEqual(scenario.tags, kept);
    assert.deepEqual((await ok(me('PATCH', `/qa/scenarios/${scenario.id}`, { account_id: account.id, tags: ['#web'] }))).tags, ['web']);
    const profile = await ok(me('POST', '/security/profiles', { account_id: account.id, name: 'Look', target_runtime: runtime(), tags: typed }), 201);
    assert.deepEqual(profile.tags, kept);
    assert.deepEqual((await ok(me('PATCH', `/security/profiles/${profile.id}`, { account_id: account.id, tags: ['#web'] }))).tags, ['web']);
    const memo = await ok(me('POST', '/memos', { title: 'Shopping', labels: typed }), 201);
    assert.deepEqual(memo.labels, kept);
    assert.deepEqual((await ok(me('PATCH', `/memos/${memo.id}`, { labels: ['#web'] }))).labels, ['web']);
    assert.equal((await me('PATCH', `/memos/${memo.id}`, { labels: ['x'.repeat(61)] })).status, 400);
  });

  test('a tag on a schedule does not put its next run off, a new interval does', async () => {
    const hour = 3_600_000;
    const made = await ok(me('POST', '/automation-schedules', {
      account_id: account.id, name: 'Hourly', task_prompt: 'look', target_runtime: runtime(), interval_ms: hour, tags: ['night'],
    }), 201);
    assert.deepEqual(made.tags, ['night']);
    const due = new Date(Date.now() + 5 * 60_000);
    await ds.getRepository('AutomationSchedule').update(made.id, { next_run_at: due });
    const patch = body => ok(me('PATCH', `/automation-schedules/${made.id}`, { account_id: account.id, ...body }));
    const tagged = await patch({ tags: ['night', 'ops'] });
    assert.deepEqual([tagged.tags, new Date(tagged.next_run_at).getTime()], [['night', 'ops'], due.getTime()]);
    // The editor sends every field again.
    const saved = await patch({ name: 'Every hour', task_prompt: 'look', cron: null, interval_ms: hour, enabled: true, tags: ['ops'] });
    assert.deepEqual([saved.name, saved.tags, new Date(saved.next_run_at).getTime()], ['Every hour', ['ops'], due.getTime()]);
    assert.ok(new Date((await patch({ interval_ms: 2 * hour })).next_run_at).getTime() > Date.now() + 1.9 * hour);
    assert.equal((await patch({ enabled: false })).next_run_at, null);
    assert.ok((await patch({ enabled: true })).next_run_at);
  });

  test('the words in use are listed once with where they are, and only from one\'s own accounts', async () => {
    const mine = await createAccount(app, modules.getDataSourceToken, 'tag-words', { ownerUserId: owner.id });
    const save = (entity, values) => ds.getRepository(entity).save(values);
    await save('Project', [{ account_id: mine.id, name: 'a', tags: '["Alpha"]' }, { account_id: mine.id, name: 'b', tags: '["alpha","beta"]' }]);
    await save('RuntimeHost', [{ account_id: mine.id, name: 'h', tags: '["alpha"]' }, { account_id: mine.id, name: 'gone', is_active: 0, tags: '["removed-host"]' }]);
    await save('Ticket', [{ account_id: mine.id, title: 't', tags: '["alpha"]' }, { account_id: mine.id, title: 'old', tags: '["archived"]', archived_at: new Date() }]);
    await save('Memo', [
      { account_id: mine.id, title: 'm', body: '', labels: '["memo-only"]', state: 'active', edited_at: new Date().toISOString() },
      { account_id: mine.id, title: 'thrown away', body: '', labels: '["trash"]', state: 'trash', edited_at: new Date().toISOString() },
    ]);
    await save('Project', { account_id: foreign.id, name: 'theirs', tags: '["secret-word"]' });
    const words = async call => Object.fromEntries((await ok(call('GET', '/tags'))).tags.map(row => [row.tag, row]));
    const known = await words(me);
    assert.deepEqual(known.Alpha, { tag: 'Alpha', count: 4, kinds: { project: 2, host: 1, ticket: 1 } });
    assert.deepEqual(known['memo-only'].kinds, { memo: 1 });
    for (const word of ['alpha', 'removed-host', 'archived', 'trash', 'secret-word']) assert.equal(known[word], undefined, word);
    assert.deepEqual(Object.keys(await words(as(other, foreign.id))), ['secret-word']);
    assert.equal((await fetch(`${base}/api/tags`)).status, 401);
  });

  test('MCP reads and sets the same tags, on the caller\'s own Hosts only', async () => {
    const full = mcp(runtimeHostKeyForAgent(host.id));
    const project = await tool(full, 'save_project', { name: 'from mcp', tags: ['#game'] });
    assert.deepEqual(project.tags, ['game']);
    assert.deepEqual((await tool(full, 'save_project', { project_id: project.id, description: 'x' })).tags, ['game']);
    assert.deepEqual((await tool(full, 'list_projects', {})).find(row => row.id === project.id).tags, ['game']);

    const action = await tool(full, 'save_action', { account_id: account.id, name: 'Backup', prompt: 'x', target_runtimes: [runtime()], tags: ['nightly'] });
    assert.deepEqual(action.tags, ['nightly']);
    assert.deepEqual((await tool(full, 'save_action', { account_id: account.id, id: action.id, name: 'Backup' })).tags, ['nightly'], 'left out: unchanged');
    assert.deepEqual((await tool(full, 'search_actions', { account_id: account.id, query: 'NIGHT' })).map(row => row.id), [action.id]);

    const schedule = await tool(full, 'create_automation_schedule', { account_id: account.id, name: 'Nightly', action_id: action.id, cron: '0 3 * * *', tags: ['nightly'] });
    assert.deepEqual(schedule.tags, ['nightly']);
    assert.deepEqual((await tool(full, 'update_automation_schedule', { account_id: account.id, schedule_id: schedule.id, tags: [] })).tags, []);

    assert.deepEqual(await tool(full, 'set_host_tags', { manager_id: host.id, tags: ['#gpu', 'home'] }), { manager_id: host.id, tags: ['gpu', 'home'] });
    assert.deepEqual((await tool(full, 'list_session_hosts', {})).hosts.map(row => [row.manager_id, row.tags]), [[host.id, ['gpu', 'home']]]);
    for (const manager_id of [foreignHost.id, randomUUID()]) {
      assert.equal((await full.callTool('set_host_tags', { manager_id, tags: ['x'] })).error?.code, 'host_unknown');
    }
    const read = await createApiKey(app, modules.getDataSourceToken, null, { scope: 'read', accountId: account.id, hostId: host.id });
    assert.ok((await mcp(read.raw_key).callTool('set_host_tags', { manager_id: host.id, tags: [] })).isError, 'a read key does not write');
    // The Hosts page is for administrators; an account whose owner is none does not get around that here.
    await ds.getRepository('User').update(owner.id, { role: 'user', permissions: JSON.stringify(['agent_sessions.use']) });
    assert.equal((await full.callTool('set_host_tags', { manager_id: host.id, tags: [] })).error?.code, 'owner_permission_required');
    assert.deepEqual(JSON.parse((await ds.getRepository('RuntimeHost').findOneByOrFail({ id: host.id })).tags), ['gpu', 'home']);
    await ds.getRepository('User').update(owner.id, { role: 'admin' });
  });
});
