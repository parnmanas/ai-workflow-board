import assert from 'node:assert/strict';
import test from 'node:test';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createProject, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';

// docs/skills.md "MCP로 카탈로그 관리" — the owner's native session creates, versions and assigns account skills
// with the same rules as Knowledge → Skills; other callers and other accounts are refused.
test('skill catalog tools write account skills only from the owner native session', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken());
  const account = await createAccount(app, modules.getDataSourceToken, 'skill-tools');
  const other = await createAccount(app, modules.getDataSourceToken, 'skill-tools-other');
  const owner = await createUser(app, modules.getDataSourceToken, { role: 'admin' });
  const otherOwner = await createUser(app, modules.getDataSourceToken, { role: 'admin' });
  await ds.getRepository('Account').update(account.id, { owner_user_id: owner.id });
  await ds.getRepository('Account').update(other.id, { owner_user_id: otherOwner.id });
  const host = await createAgent(app, modules.getDataSourceToken, account.id, { type: 'manager' });
  const otherHost = await createAgent(app, modules.getDataSourceToken, other.id, { type: 'manager' });
  await ds.getRepository('AgentSessionExecution').insert([
    { account_id: account.id, manager_id: host.id, cli: 'claude', session_id: 'native' },
    { account_id: other.id, manager_id: otherHost.id, cli: 'claude', session_id: 'foreign' },
  ]);
  function client(apiKey, session) {
    const mcp = new McpClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey, extraHeaders: session ? {
      'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': session,
    } : {} });
    t.after(() => mcp.close());
    return mcp;
  }
  const native = client(runtimeHostKeyForAgent(host.id), 'native');
  const call = (name, args = {}) => native.callTool(name, args);
  const denied = (response, code) => assert.equal(response?.error?.code, code, JSON.stringify(response));

  denied(await client(runtimeHostKeyForAgent(host.id)).callTool('save_skill', { slug: 'game-flow', body: '# Flow' }), 'native_session_required');
  denied(await client(runtimeHostKeyForAgent(host.id), 'unknown').callTool('list_skills', {}), 'native_session_required');
  const runtime = await createApiKey(app, modules.getDataSourceToken, host.id, { accountId: account.id });
  await ds.getRepository('ApiKey').update(runtime.id, { name: 'runtime:worker:rt-1234567890123456' });
  denied(await client(runtime.raw_key, 'native').callTool('save_skill', { slug: 'game-flow', body: '# Flow' }), 'host_key_required');
  const users = ds.getRepository('User');
  await users.update(owner.id, { role: 'user', permissions: JSON.stringify(['agent_sessions.use']) });
  denied(await call('save_skill', { slug: 'game-flow', body: '# Flow' }), 'owner_permission_required');
  await users.update(owner.id, { role: 'user', permissions: JSON.stringify(['agent_sessions.use', 'admin.agents']) });

  const created = await call('save_skill', { slug: 'game-flow', name: 'Game flow', description: 'Use when starting a game.', body: '# Flow v1' });
  assert.equal(created.action, 'created', JSON.stringify(created));
  assert.equal(created.version.version, 1);
  assert.equal(created.skill.scope, 'account');
  assert.equal(created.skill.name, 'Game flow');
  const versions = ds.getRepository('SkillVersion');
  assert.equal((await versions.findOneBy({ id: created.version.id })).created_by, owner.id);
  const same = await call('save_skill', { slug: 'game-flow', body: '# Flow v1' });
  assert.equal(same.action, 'unchanged');
  assert.equal(same.version.id, created.version.id);
  assert.equal(same.metadata_updated, false);
  const published = await call('save_skill', {
    slug: 'game-flow', description: 'Use when starting or shipping a game.', body: '# Flow v2',
    support_files: [{ path: 'templates/pre-commit', content: '#!/bin/sh\n' }],
  });
  assert.equal(published.action, 'published');
  assert.equal(published.version.version, 2);
  assert.equal(published.metadata_updated, true);
  assert.equal(published.skill.description, 'Use when starting or shipping a game.');
  assert.equal(published.skill.name, 'Game flow');
  const reverted = await call('save_skill', { slug: 'game-flow', body: '# Flow v1' });
  assert.equal(reverted.action, 'unchanged', 'an earlier identical version is reused, never duplicated');
  assert.equal(reverted.version.version, 1);
  assert.equal(await versions.countBy({ skill_id: created.skill.id }), 2);
  denied(await call('save_skill', { slug: 'leaky', body: 'password = abcdefghijklmnopqrstuvwxyz' }), 'skill_secret_detected');

  const definitions = ds.getRepository('Skill');
  const global = await definitions.save({ slug: 'catalog-tools-global', name: 'Global fixture', source_kind: 'builtin', source_id: 'fixture-pack' });
  await versions.save({ skill_id: global.id, version: 1, body: '# Global', digest: 'catalog-tools-global-1', created_by: 'builtin:fixture-pack' });
  denied(await call('save_skill', { slug: 'catalog-tools-global', body: '# Silent shadow' }), 'skill_slug_global');
  const retired = await call('save_skill', { slug: 'retired-skill', body: '# Retired' });
  await definitions.update(retired.skill.id, { status: 'quarantined' });
  denied(await call('save_skill', { slug: 'retired-skill', body: '# Revived' }), 'skill_quarantined');
  denied(await call('assign_skill', { slug: 'retired-skill', scope: 'account' }), 'skill_quarantined');

  const project = await createProject(app, modules.getDataSourceToken, account.id, { name: 'game' });
  const foreignProject = await createProject(app, modules.getDataSourceToken, other.id, { name: 'foreign-game' });
  const shared = await call('assign_skill', { slug: 'game-flow', scope: 'account' });
  assert.equal(shared.scope, 'account', JSON.stringify(shared));
  assert.equal(shared.version, 2);
  const pinned = await call('assign_skill', { slug: 'game-flow', scope: 'project', project_id: project.id, version: 1 });
  assert.equal(pinned.scope, 'project');
  assert.equal(pinned.project_id, project.id);
  assert.equal(pinned.version, 1);
  assert.equal((await call('get_skill', { slug: 'game-flow', project_id: project.id })).body, '# Flow v1', 'the project pin beats the shared one');
  assert.equal((await call('get_skill', { slug: 'game-flow' })).body, '# Flow v2');
  const repinned = await call('assign_skill', { slug: 'game-flow', scope: 'project', project_id: project.id });
  assert.equal(repinned.assignment_id, pinned.assignment_id);
  assert.equal(repinned.version, 2);
  const builtin = await call('assign_skill', { slug: 'catalog-tools-global', scope: 'project', project_id: project.id });
  assert.equal(builtin.skill_scope, 'global', 'a visible global skill can be assigned');
  denied(await call('assign_skill', { slug: 'game-flow', scope: 'project' }), 'project_required');
  const foreignPin = await call('assign_skill', { slug: 'game-flow', scope: 'project', project_id: foreignProject.id });
  assert.equal(foreignPin.isError, true, JSON.stringify(foreignPin));
  assert.match(JSON.stringify(foreignPin.error), /not found/, 'another account\'s project is never a target');
  denied(await call('assign_skill', { slug: 'missing-skill', scope: 'account' }), 'skill_not_found');
  denied(await call('assign_skill', { slug: 'game-flow', scope: 'account', version: 9 }), 'skill_version_not_found');

  const knowledge = await call('get_knowledge', { project_id: project.id });
  assert.ok(knowledge.skills.some((skill) => skill.slug === 'game-flow' && skill.scope === 'project'), JSON.stringify(knowledge.skills));
  const catalog = await call('list_skills');
  const row = catalog.skills.find((skill) => skill.slug === 'game-flow');
  assert.equal(row.latest_version, 2);
  assert.equal(row.scope, 'account');
  assert.equal(row.body, undefined);
  assert.equal(catalog.assignments.filter((assignment) => assignment.skill_slug === 'game-flow').length, 2);

  const foreign = client(runtimeHostKeyForAgent(otherHost.id), 'foreign');
  assert.equal((await foreign.callTool('list_skills', {})).skills.some((skill) => skill.slug === 'game-flow'), false);
  denied(await foreign.callTool('unassign_skill', { assignment_id: pinned.assignment_id }), 'assignment_not_found');
  assert.equal((await foreign.callTool('save_skill', { slug: 'game-flow', body: '# Other account' })).action, 'created');

  assert.deepEqual(await call('unassign_skill', { assignment_id: shared.assignment_id }), { deleted: true });
  denied(await call('unassign_skill', { assignment_id: shared.assignment_id }), 'assignment_not_found');
  assert.equal((await call('list_skills')).assignments.some((assignment) => assignment.id === shared.assignment_id), false);
});
