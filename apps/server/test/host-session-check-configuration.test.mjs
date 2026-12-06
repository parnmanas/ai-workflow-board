import assert from 'node:assert/strict';
import test from 'node:test';
import { IsNull } from 'typeorm';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { SkillsService } from '../dist/modules/skills/skills.service.js';

test('configure_host_session_checks provisions a trusted shared pin within one native caller account', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken());
  const skills = app.get(SkillsService);
  const account = await createAccount(app, modules.getDataSourceToken, 'checks');
  const other = await createAccount(app, modules.getDataSourceToken, 'checks-other');
  const owner = await createUser(app, modules.getDataSourceToken, { role: 'admin' });
  await ds.getRepository('Account').update(account.id, { owner_user_id: owner.id });
  const host = await createAgent(app, modules.getDataSourceToken, account.id, { type: 'manager' });
  const execution = { account_id: account.id, manager_id: host.id, cli: 'codex', session_id: 'source' };
  await ds.getRepository('AgentSessionExecution').insert(execution);
  function client(session) {
    const mcp = new McpClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: runtimeHostKeyForAgent(host.id), extraHeaders: session ? {
      'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': session,
    } : {} });
    t.after(() => mcp.close());
    return mcp;
  }
  const native = client('source');
  const configure = (enabled) => native.callTool('configure_host_session_checks', { enabled });
  const denied = (response, code) => assert.equal(response.error?.code, code, JSON.stringify(response));
  denied(await client().callTool('configure_host_session_checks', { enabled: true }), 'native_session_required');
  denied(await client('unknown').callTool('configure_host_session_checks', { enabled: true }), 'native_session_required');

  const users = ds.getRepository('User');
  await users.update(owner.id, { role: 'user', permissions: JSON.stringify(['agent_sessions.use', 'admin.agents']) });
  denied(await configure(true), 'owner_permission_required');
  await users.update(owner.id, { role: 'admin' });

  const slug = 'awb-session-status-check';
  const definitions = ds.getRepository('Skill');
  const versions = ds.getRepository('SkillVersion');
  const assignments = ds.getRepository('RuntimeSkillAssignment');
  const author = 'builtin:awb-builtin-pack';
  const builtin = await definitions.findOneBy({ slug, account_id: IsNull() }) ?? await definitions.save({
    slug, name: slug, source_kind: 'builtin', source_id: 'awb-builtin-pack',
  });
  const latest = await versions.findOne({ where: { skill_id: builtin.id }, order: { version: 'DESC' } });
  let number = latest?.version ?? 0;
  const version = (body, created_by) => versions.save({ skill_id: builtin.id, version: ++number, body, digest: `fixture-${number}`, created_by });
  const v1 = await version('trusted revision', author);
  await version('manual global revision', owner.id);
  const enabled = await Promise.all([configure(true), configure(true)]);
  for (const state of enabled) {
    assert.equal(state.enabled, true, JSON.stringify(state));
    assert.equal(state.version, v1.version);
    assert.equal(state.managed_by_tool, true);
    assert.equal(state.assignment_id, enabled[0].assignment_id);
  }
  assert.equal((await native.callTool('get_skill', { slug })).body, v1.body);
  const v2 = await version('newer trusted revision', author);
  assert.equal((await configure(true)).version, v1.version, 're-enabling preserves even the tool-created pin');
  assert.equal((await configure(false)).enabled, false);
  const newer = await configure(true);
  assert.equal(newer.version, v2.version);
  await skills.repin(account.id, newer.assignment_id, v1.id, owner.id);
  const retained = await configure(false);
  assert.equal(retained.managed_by_tool, false);
  assert.equal(retained.enabled, true);
  assert.equal(retained.version, v1.version);
  assert.equal(await assignments.countBy({ account_id: other.id }), 0);

  const shadow = await skills.create(account.id, { slug, body: '# Account fork' }, owner.id);
  await skills.assign(account.id, shadow.id, { skill_version_id: shadow.version.id, target: { scope: 'account' } }, owner.id);
  denied(await configure(true), 'skill_slug_conflict');
  await definitions.update(builtin.id, { status: 'quarantined' });
  denied(await configure(true), 'skill_quarantined');
  const foreignMove = await ds.getRepository('RuntimeHost').update(host.id, { account_id: other.id });
  assert.equal(foreignMove.affected, 1);
  await assert.rejects(() => configure(false), /Key does not belong to an active host in its account/);
  assert.equal(await assignments.countBy({ account_id: account.id }), 2);
});
