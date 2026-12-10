// 프로젝트의 "맡긴 작업의 완료 기준" — Project.completion_default
// (docs/tickets.md → Project, common/project-completion.ts).
//
// 오퍼레이터가 프로젝트 폴더의 세션에 작업을 맡길 때 어디까지 하게 할지의 기본값이다:
// commit(커밋까지, push 안 함) · push(push까지) · deploy(배포까지).
//
// 고정하는 계약:
//   1. 새 프로젝트는 값을 주지 않으면 commit 이다 — 시키지 않은 push 는 기본으로 일어나지 않는다.
//   2. REST(POST/PATCH /projects)와 MCP(save_project)가 세 값만 받고, 다른 값은
//      저장하지 않고 거부한다. 값을 안 보내면(undefined) 저장된 값을 건드리지 않는다.
//   3. REST(GET /projects, /projects/:id)와 MCP(list_projects, get_project) 응답에
//      항상 실린다.
//   4. 이 컬럼이 없던 시절의 행, 모르는 값이 들어 있는 행은 commit 으로 읽힌다.
//
// 컴파일된 dist/ 대상으로 실행한다(`npm run build -w server`). DB 는 메모리 sql.js 다.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { Project } from '../dist/entities/Project.js';
import { ProjectHostFolder } from '../dist/entities/ProjectHostFolder.js';
import { RuntimeHost } from '../dist/entities/RuntimeHost.js';
import { ProjectInputError, ProjectsService } from '../dist/modules/projects/projects.service.js';
import { ProjectsController } from '../dist/modules/projects/projects.controller.js';
import { registerProjectTools } from '../dist/modules/mcp/tools/project-tools.js';
import { sessionStore } from '../dist/modules/mcp/internal/session-store.js';
import {
  DEFAULT_PROJECT_COMPLETION,
  PROJECT_COMPLETION_VALUES,
  isProjectCompletion,
  normalizeProjectCompletion,
} from '../dist/common/project-completion.js';

const ACCOUNT = 'acct-completion';
const ENTITIES = [Project, ProjectHostFolder, RuntimeHost];

let ds, service, controller, host;
const tools = {};

before(async () => {
  ds = await new DataSource({ type: 'sqljs', entities: ENTITIES, synchronize: true, logging: false }).initialize();
  host = await ds.getRepository(RuntimeHost).save({ name: 'completion-host', hostname: 'test', account_id: ACCOUNT });
  service = new ProjectsService(ds);
  controller = new ProjectsController(service, ds);
  const server = { tool(name, description, schema, handler) { tools[name] = { description, schema: z.object(schema), handler }; } };
  registerProjectTools(server, { dataSource: ds, projectsService: service });
});
after(async () => { if (ds?.isInitialized) await ds.destroy(); });

/** One REST call through the real controller method; returns what the client would receive. */
async function rest(method, ...args) {
  const req = {
    currentUser: { id: 'u1', role: 'admin', permissions: [] },
    currentAccountId: ACCOUNT,
    accessibleAccountIds: [ACCOUNT],
    headers: {},
    query: {},
  };
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await controller[method](...args, req, res);
  return { status: res.statusCode, body: res.body };
}

/** One MCP tool call the way the SDK makes it: the schema parses the arguments first. */
async function mcp(name, args = {}) {
  const sessionId = randomUUID();
  sessionStore.register(sessionId, { close: async () => {} }, {}, { source: 'db', scope: 'full', accountId: ACCOUNT, agentId: host.id });
  try {
    const result = await tools[name].handler(tools[name].schema.parse(args), { sessionId });
    return { result, data: JSON.parse(result.content[0].text) };
  } finally { sessionStore.remove(sessionId); }
}

const stored = async (id) => (await ds.getRepository(Project).findOneByOrFail({ id })).completion_default;

test('the accepted values are commit, push and deploy; anything else normalizes to commit', () => {
  assert.deepEqual([...PROJECT_COMPLETION_VALUES], ['commit', 'push', 'deploy']);
  assert.equal(DEFAULT_PROJECT_COMPLETION, 'commit');
  for (const value of PROJECT_COMPLETION_VALUES) {
    assert.equal(isProjectCompletion(value), true, value);
    assert.equal(normalizeProjectCompletion(value), value);
  }
  for (const value of [undefined, null, '', 'Deploy', 'release', ' push', 1, true, {}, ['push']]) {
    assert.equal(isProjectCompletion(value), false, JSON.stringify(value));
    assert.equal(normalizeProjectCompletion(value), 'commit', JSON.stringify(value));
  }
});

test('REST: a new project stops at commit, can be moved to deploy, and keeps its value when a later edit does not name it', async () => {
  const created = await rest('create', '', { name: 'rest-project', repo_url: 'https://example.invalid/rest.git' });
  assert.equal(created.status, 201);
  assert.equal(created.body.completion_default, 'commit');
  assert.equal(await stored(created.body.id), 'commit');

  const updated = await rest('update', created.body.id, { completion_default: 'deploy' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.completion_default, 'deploy');
  assert.equal(await stored(created.body.id), 'deploy');

  // An edit of another field must not reset it.
  const renamed = await rest('update', created.body.id, { description: 'edited' });
  assert.equal(renamed.body.completion_default, 'deploy');
  assert.equal(renamed.body.description, 'edited');

  const one = await rest('get', created.body.id);
  assert.equal(one.status, 200);
  assert.equal(one.body.completion_default, 'deploy');
  const list = await rest('list', '');
  assert.equal(list.body.find((p) => p.id === created.body.id).completion_default, 'deploy');

  const explicit = await rest('create', '', { name: 'rest-push', repo_url: 'https://example.invalid/push.git', completion_default: 'push' });
  assert.equal(explicit.status, 201);
  assert.equal(explicit.body.completion_default, 'push');
});

test('REST: a value outside the three is a 400 and nothing is stored', async () => {
  const project = (await rest('create', '', { name: 'rest-reject', completion_default: 'push' })).body;
  const before = await ds.getRepository(Project).count();
  for (const value of ['release', 'Deploy', '', null, 3, true]) {
    const patched = await rest('update', project.id, { completion_default: value, description: 'must not be saved' });
    assert.equal(patched.status, 400, JSON.stringify(value));
    assert.equal(patched.body.code, 'invalid_project');
    assert.match(patched.body.error, /completion_default must be one of: commit, push, deploy/);

    const posted = await rest('create', '', { name: 'never-created', completion_default: value });
    assert.equal(posted.status, 400, JSON.stringify(value));
  }
  assert.equal(await stored(project.id), 'push');
  assert.equal((await rest('get', project.id)).body.description, '', 'a rejected PATCH saves none of its fields');
  assert.equal(await ds.getRepository(Project).count(), before, 'a rejected POST creates no project');
  await assert.rejects(service.update(project.id, ACCOUNT, { completion_default: 'release' }), ProjectInputError);
});

test('MCP: save_project stores the value, get_project and list_projects return it', async () => {
  const created = await mcp('save_project', { name: 'mcp-project', repo_url: 'https://example.invalid/mcp.git' });
  assert.ok(!created.result.isError, JSON.stringify(created.result));
  assert.equal(created.data.completion_default, 'commit');

  const updated = await mcp('save_project', { project_id: created.data.id, completion_default: 'deploy' });
  assert.ok(!updated.result.isError, JSON.stringify(updated.result));
  assert.equal(updated.data.completion_default, 'deploy');
  assert.equal(await stored(created.data.id), 'deploy');

  // A save that names other fields only leaves it alone.
  const touched = await mcp('save_project', { project_id: created.data.id, instructions: 'npm test' });
  assert.equal(touched.data.completion_default, 'deploy');

  const one = await mcp('get_project', { project_id: created.data.id });
  assert.equal(one.data.completion_default, 'deploy');
  const list = await mcp('list_projects');
  assert.equal(list.data.find((p) => p.id === created.data.id).completion_default, 'deploy');
  for (const row of list.data) assert.ok(PROJECT_COMPLETION_VALUES.includes(row.completion_default), row.name);

  const pushed = await mcp('save_project', { name: 'mcp-push', completion_default: 'push' });
  assert.equal(pushed.data.completion_default, 'push');
});

test('MCP: the save_project schema offers exactly the three values and explains each', () => {
  const schema = tools.save_project.schema;
  for (const value of PROJECT_COMPLETION_VALUES) {
    assert.equal(schema.safeParse({ name: 'x', completion_default: value }).success, true, value);
  }
  for (const value of ['release', 'Deploy', '', null, 3]) {
    assert.equal(schema.safeParse({ name: 'x', completion_default: value }).success, false, JSON.stringify(value));
  }
  assert.equal(schema.safeParse({ name: 'x' }).success, true, 'the field is optional');
  const described = schema.shape.completion_default.description || '';
  for (const value of PROJECT_COMPLETION_VALUES) assert.ok(described.includes(`"${value}"`), `describes ${value}`);
  assert.match(tools.get_project.description, /completion_default/);
});

test('MCP: a value that reaches the handler past the schema is still refused by the service', async () => {
  const project = (await mcp('save_project', { name: 'mcp-reject', completion_default: 'push' })).data;
  const sessionId = randomUUID();
  sessionStore.register(sessionId, { close: async () => {} }, {}, { source: 'db', scope: 'full', accountId: ACCOUNT, agentId: host.id });
  try {
    const result = await tools.save_project.handler({ project_id: project.id, completion_default: 'release' }, { sessionId });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /completion_default must be one of/);
  } finally { sessionStore.remove(sessionId); }
  assert.equal(await stored(project.id), 'push');
});

test('a stored value this server does not know reads as commit everywhere', async () => {
  const repo = ds.getRepository(Project);
  const row = await repo.save(repo.create({ account_id: ACCOUNT, name: 'unknown-value', completion_default: 'release' }));
  assert.equal(await stored(row.id), 'release', 'the row really holds the unknown value');
  assert.equal((await service.view(row)).completion_default, 'commit');
  assert.equal((await rest('get', row.id)).body.completion_default, 'commit');
  assert.equal((await mcp('get_project', { project_id: row.id })).data.completion_default, 'commit');
  assert.equal((await mcp('list_projects')).data.find((p) => p.id === row.id).completion_default, 'commit');
});

test('a project row written before the column existed reads as commit after the boot-time schema sync', async () => {
  // Build a database whose projects table has no completion_default column (the
  // schema before this field), with one row in it.
  const old = await new DataSource({ type: 'sqljs', entities: ENTITIES, synchronize: true, logging: false }).initialize();
  let bytes;
  const id = randomUUID();
  try {
    await old.query('ALTER TABLE projects DROP COLUMN completion_default');
    await old.query(
      'INSERT INTO projects (id, account_id, name, description, repo_url, default_branch, use_pr, instructions) VALUES (?,?,?,?,?,?,?,?)',
      [id, ACCOUNT, 'predates-column', '', 'https://example.invalid/old.git', 'main', 1, ''],
    );
    const columns = (await old.query('PRAGMA table_info(projects)')).map((c) => c.name);
    assert.equal(columns.includes('completion_default'), false, 'the old schema has no such column');
    bytes = old.driver.export();
  } finally { await old.destroy(); }

  // Boot on that database the way the server does: synchronize adds the column.
  const booted = await new DataSource({ type: 'sqljs', database: bytes, entities: ENTITIES, synchronize: true, logging: false }).initialize();
  try {
    const row = await booted.getRepository(Project).findOneByOrFail({ id });
    assert.equal(row.name, 'predates-column', 'the existing row survives the sync');
    assert.equal(row.use_pr, true, 'with its other fields intact');
    assert.equal(row.completion_default, 'commit');
    const svc = new ProjectsService(booted);
    assert.equal((await svc.view(row)).completion_default, 'commit');
    assert.equal((await svc.update(id, ACCOUNT, { completion_default: 'push' })).completion_default, 'push');
  } finally { await booted.destroy(); }
});
