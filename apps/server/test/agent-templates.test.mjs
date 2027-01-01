import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, TableColumn } from 'typeorm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { AgentTemplate } = require('../dist/entities/AgentTemplate');
const { AutoAgent } = require('../dist/entities/AutoAgent');
const { Project } = require('../dist/entities/Project');
const { RuntimeHost } = require('../dist/entities/RuntimeHost');
const { Action } = require('../dist/entities/Action');
const { runtimeIdentityKey } = require('../dist/common/runtime-spec');
const { ApiKey } = require('../dist/entities/ApiKey');
const { AgentTemplatesController } = require('../dist/modules/agent-manager/agent-templates.controller');
const { AgentTemplates1760000000090 } = require('../dist/database/migrations/1760000000090-AgentTemplates');

const folder = mkdtempSync(join(tmpdir(), 'awb-agent-templates-'));
test.after(() => rmSync(folder, { recursive: true, force: true }));
let files = 0;

async function database() {
  const db = new DataSource({ type: 'sqljs', location: join(folder, `${++files}.db`), entities: [AgentTemplate, AutoAgent, Project, RuntimeHost, ApiKey, Action], synchronize: true });
  await db.initialize(); return db;
}

test('Agent templates CRUD persists preferences and rejects Agent ownership/folders', async () => {
  const db = await database();
  try {
    const hosts = db.getRepository(RuntimeHost);
    const host = await hosts.save(hosts.create({ name: 'host', hostname: 'host', account_id: 'account-a' }));
    const controller = new AgentTemplatesController(db.getRepository(AgentTemplate), hosts, { list: () => [] });
    const req = { accessibleAccountIds: ['account-a'] };
    const input = { name: 'Code', host_id: host.id, cli: 'codex', model: 'test-model', effort: 'high', runtime_config: { strategy: 'single', permission_mode: 'approve' } };
    const saved = await controller.create(input, req);
    assert.equal(saved.model, 'test-model'); assert.equal(saved.effort, 'high');
    for (const field of ['working_dir', 'agent_id', 'account_id', 'role_prompt']) {
      await assert.rejects(controller.create({ ...input, [field]: '/tmp/repo' }, req), /Only name/);
      await assert.rejects(controller.update(saved.id, { [field]: '/tmp/repo' }, req), /Only name/);
    }
    await assert.rejects(controller.create({ ...input, host_id: 'missing' }, req), /Runtime Host not available/);
    await assert.rejects(controller.create({ ...input, cli: 'unknown' }, req), /Unknown executable runtime/);
    await assert.rejects(controller.create({ ...input, runtime_config: { strategy: 'wrong' } }, req), /strategy/);
    await controller.update(saved.id, { name: 'Updated', effort: null }, req);
    assert.equal((await controller.list(req))[0].name, 'Updated');
    assert.equal((await controller.list(req))[0].effort, null);
    await controller.remove(saved.id, req); assert.deepEqual(await controller.list(req), []);
    await assert.rejects(controller.update(saved.id, { name: 'gone' }, req), /not found/);
    const columns = (await db.createQueryRunner().getTable('agent_templates')).columns.map((c) => c.name);
    assert.equal(columns.includes('working_dir'), false);
  } finally { await db.destroy(); }
});

test('cleanup preserves host keys and inline execution specs, drops legacy ownership idempotently', async () => {
  const db = await database();
  try {
    const qr = db.createQueryRunner();
    await qr.query('CREATE TABLE agents (id varchar PRIMARY KEY, name varchar, type varchar, account_id varchar, working_dir varchar)');
    await qr.query("INSERT INTO agents VALUES ('manager-old', 'Host', 'manager', NULL, '/obsolete')");
    await qr.query('CREATE TABLE accounts (id varchar PRIMARY KEY, assistant_agent_id varchar, name varchar)');
    await qr.query("INSERT INTO accounts VALUES ('ws', 'manager-old', 'preserved')");
    await qr.addColumn('api_keys', new TableColumn({ name: 'agent_id', type: 'varchar', isNullable: true }));
    await qr.query("INSERT INTO api_keys (id, name, key, agent_id) VALUES ('key', 'pair', 'hashed-secret', 'manager-old')");
    await qr.query('CREATE TABLE chat_room_participants (id varchar PRIMARY KEY, runtime_spec text)');
    const spec = { manager_agent_id: 'manager-old', cli: 'codex', working_dir: '/execution', model: 'm' };
    await qr.query('INSERT INTO chat_room_participants VALUES (?, ?)', ['p', JSON.stringify(spec)]);
    await qr.query('CREATE TABLE agent_skill_assignments (id varchar, account_id varchar, agent_id varchar, skill_id varchar, skill_version_id varchar, board_id varchar, role_slug varchar, assigned_by varchar, created_at datetime)');
    await qr.query("INSERT INTO agent_skill_assignments VALUES ('keep', 'ws', 'rt-0123456789abcdef', 'skill', 'v', '', '', 'u', CURRENT_TIMESTAMP), ('drop', 'ws', 'old-agent', 'skill', 'v', '', '', 'u', CURRENT_TIMESTAMP)");
    await qr.query('CREATE TABLE outreach_channels (id varchar PRIMARY KEY, classifier_agent_id varchar)');
    const migration = new AgentTemplates1760000000090();
    await migration.up(qr); await migration.up(qr);
    assert.equal(await qr.hasTable('agents'), false);
    assert.equal(await qr.hasTable('agent_skill_assignments'), false);
    assert.deepEqual((await qr.query('SELECT id, runtime_key FROM runtime_skill_assignments')), [{ id: 'keep', runtime_key: 'rt-0123456789abcdef' }]);
    assert.equal(await qr.hasColumn('outreach_channels', 'classifier_agent_id'), false);
    assert.equal(await qr.hasColumn('outreach_channels', 'classifier_runtime'), true);
    assert.equal(await qr.hasColumn('api_keys', 'agent_id'), false);
    assert.equal(await qr.hasColumn('accounts', 'assistant_agent_id'), false);
    assert.equal((await qr.query('SELECT host_id FROM api_keys'))[0].host_id, 'manager-old');
    assert.equal((await qr.query('SELECT name FROM accounts'))[0].name, 'preserved');
    assert.deepEqual(JSON.parse((await qr.query('SELECT runtime_spec FROM chat_room_participants'))[0].runtime_spec), spec);
    assert.equal(await qr.hasColumn('agent_templates', 'working_dir'), false);
  } finally { await db.destroy(); }
});


test('action target keys are derived from runtime specs and have no legacy DB columns', async () => {
  const db = await database();
  try {
    const spec = { manager_agent_id: 'h', cli: 'codex', working_dir: '/repo', folder_scope: 'shared', model: null, credential_id: null, cli_runtime_profile: null, label: '', role_prompt: '', runtime_config: { strategy: 'single', permission_mode: 'approve' } };
    const actions = db.getRepository(Action);
    const row = await actions.save(actions.create({ account_id: 'w', name: 'Run', target_runtimes: [spec], target_agent_id: 'obsolete-agent' }));
    const loaded = await actions.findOneByOrFail({ id: row.id });
    assert.equal(loaded.target_agent_id, runtimeIdentityKey(spec));
    assert.deepEqual(JSON.parse(loaded.target_agent_ids), [runtimeIdentityKey(spec)]);
    const runner = db.createQueryRunner();
    assert.equal(await runner.hasColumn('actions', 'target_agent_id'), false);
    assert.equal(await runner.hasColumn('actions', 'target_agent_ids'), false);
    assert.ok(await runner.hasColumn('actions', 'target_runtimes'));
  } finally { await db.destroy(); }
});


test('pre-sync cleanup reuses an existing Host binding and rejects conflicting aliases', async () => {
  const db = await database();
  try {
    const qr = db.createQueryRunner();
    const hosts = db.getRepository(RuntimeHost);
    const host = await hosts.save(hosts.create({ name: 'paired' }));
    await qr.query('CREATE TABLE agents (id varchar PRIMARY KEY, name varchar, type varchar)');
    await qr.query("INSERT INTO agents VALUES ('old-manager', 'old', 'manager')");
    await qr.addColumn('api_keys', new TableColumn({ name: 'agent_id', type: 'varchar', isNullable: true }));
    await qr.query("INSERT INTO api_keys (id, name, key, agent_id, host_id) VALUES (?, ?, ?, ?, ?)", ['linked', 'pair', 'hash1', 'old-manager', host.id]);
    await qr.query("INSERT INTO api_keys (id, name, key, agent_id, host_id) VALUES (?, ?, ?, ?, ?)", ['unlinked', 'pair2', 'hash2', 'old-manager', null]);
    await qr.query("INSERT INTO api_keys (id, name, key, agent_id, host_id) VALUES (?, ?, ?, ?, ?)", ['conflict', 'pair3', 'hash3', 'old-manager', 'other-host']);
    const migration = new AgentTemplates1760000000090();
    await assert.rejects(migration.up(qr), /conflicting Runtime Host bindings/);
    assert.equal(await qr.hasTable('agents'), true);
    await qr.query("DELETE FROM api_keys WHERE id = 'conflict'");
    await migration.up(qr);
    assert.equal(await hosts.count(), 1);
    assert.equal((await qr.query("SELECT host_id FROM api_keys WHERE id = 'unlinked'"))[0].host_id, host.id);
    assert.equal(await qr.hasTable('agents'), false);
  } finally { await db.destroy(); }
});

test('runtime identity resolves only from an active Host-bound execution credential', async () => {
  const { resolveCallerIdentityRow, callerCanAccessAccount } = require('../dist/modules/mcp/shared/authz');
  const db = await database();
  try {
    const host = await db.getRepository(RuntimeHost).save({ name: 'machine', account_id: 'account-a' });
    const runtimeKey = 'rt-0123456789abcdef';
    const keys = db.getRepository(ApiKey);
    const key = await keys.save({ name: `runtime:Coder:${runtimeKey}`, key: 'hash', host_id: host.id, account_id: 'account-a' });
    assert.deepEqual(await resolveCallerIdentityRow(db, runtimeKey), { kind: 'runtime', id: runtimeKey, name: 'Coder', account_id: 'account-a' });
    const caller = { agentId: runtimeKey, source: 'db', scope: 'full' };
    assert.equal(await callerCanAccessAccount(db, caller, 'account-a'), true);
    assert.equal(await callerCanAccessAccount(db, caller, 'account-b'), false);
    await keys.update(key.id, { is_active: 0 });
    assert.equal(await resolveCallerIdentityRow(db, runtimeKey), null);
    await keys.update(key.id, { is_active: 1 });
    await db.getRepository(RuntimeHost).delete(host.id);
    assert.equal(await resolveCallerIdentityRow(db, runtimeKey), null);
    assert.equal(await resolveCallerIdentityRow(db, '11111111-1111-4111-8111-111111111111'), null);
  } finally { await db.destroy(); }
});

test('the shared execution host catalog preserves current CLI capabilities within account ownership', async () => {
  const db = await database();
  try {
    const hosts = db.getRepository(RuntimeHost);
    const own = await hosts.save(hosts.create({ name: 'Own', hostname: 'own', account_id: 'account-a' }));
    const offline = await hosts.save(hosts.create({ name: 'Offline', hostname: 'offline', account_id: 'account-a' }));
    const other = await hosts.save(hosts.create({ name: 'Other', hostname: 'other', account_id: 'account-b' }));
    const records = [
      { agent_id: own.id, mode: 'manager', cli_adapters: ['claude'], last_seen_at: '2026-10-27T00:00:00Z' },
      { agent_id: 'alias', host_id: own.id, mode: 'manager', cli_adapters: ['codex'], chat_workdir_root: '/chat', last_seen_at: '2026-10-28T00:00:00Z' },
      { agent_id: other.id, mode: 'manager', cli_adapters: ['other-cli'], last_seen_at: '2026-10-28T00:00:00Z' },
    ];
    const controller = new AgentTemplatesController(db.getRepository(AgentTemplate), hosts, { list: () => records });
    const rows = await controller.listHosts({ accessibleAccountIds: ['account-a'] });
    assert.deepEqual(rows.map(row => row.id).sort(), [own.id, offline.id].sort());
    assert.deepEqual(rows.find(row => row.id === own.id).clis, ['codex']);
    assert.equal(rows.find(row => row.id === own.id).chat_workdir_root, '/chat');
    assert.equal(rows.find(row => row.id === offline.id).clis, undefined);
    records[1].cli_adapters = [];
    assert.deepEqual((await controller.listHosts({ accessibleAccountIds: ['account-a'] })).find(row => row.id === own.id).clis, []);
  } finally { await db.destroy(); }
});
