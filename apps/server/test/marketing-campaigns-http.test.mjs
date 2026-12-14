// Marketing 캠페인 REST · MCP 배선 — docs/marketing.md.
//
// 고정하는 것:
//   1. 소유 계정과 marketing.manage 를 함께 검사한다. 관리자도 다른 소유자의 캠페인에는 접근할 수 없다.
//   2. 생성 · 수정 입력 검증(이름 · 통화 · 금액 · 도메인), project 를 고르면 그 project 의 실행 키로 귀속.
//   3. 상태 전이: agent_runtime 없이 활성화 불가(409), 활성화하면 다음 사이클 시각이 잡히고 일시정지하면 지워진다.
//   4. 모든 변경이 감사 로그에 남는다(이전/이후 값). SSE `marketing_update` 가 사용자에게 간다.
//   5. MCP list/get_marketing_campaign 은 DB-backed 키의 캠페인을 보고, 없는 캠페인은 "없음" 으로 답한다.
//
// 실행: node --test --test-force-exit test/marketing-campaigns-http.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createProject, createUser } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';

process.env.PORT = process.env.TEST_SERVER_PORT || '0';
process.env.AGENT_DEV_MODE = 'false';

async function call(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, text };
}

test('marketing campaigns: permissions, validation, lifecycle, audit, SSE and MCP scope', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://127.0.0.1:${port}`;

  const admin = await createUser(app, getDataSourceToken, { name: 'mkt-admin', role: 'admin' });
  const marketer = await createUser(app, getDataSourceToken, { name: 'mkt-marketer', role: 'user' });
  const plain = await createUser(app, getDataSourceToken, { name: 'mkt-plain', role: 'user' });
  const mine = await createAccount(app, getDataSourceToken, 'mkt-mine', { ownerUserId: marketer.id });
  const other = await createAccount(app, getDataSourceToken, 'mkt-admin', { ownerUserId: admin.id });
  await ds.getRepository('User').update(marketer.id, { permissions: JSON.stringify(['marketing.manage']) });

  const auth = (user, accountId) => ({
    Authorization: `Bearer ${app.get(AuthService).createSession(user.id)}`,
    'Content-Type': 'application/json',
    ...(accountId ? { 'X-Account-Id': accountId } : {}),
  });
  const adminH = auth(admin, other.id);
  const marketerH = auth(marketer, mine.id);
  const api = (path, headers, init = {}) => call(`${base}/api/marketing${path}`, { headers, ...init });
  const post = (path, headers, body) => api(path, headers, { method: 'POST', body: JSON.stringify(body) });
  const patch = (path, headers, body) => api(path, headers, { method: 'PATCH', body: JSON.stringify(body) });

  // 1. 권한
  assert.equal((await api('/campaigns', auth(plain))).status, 403, 'marketing.manage is admin-only by default');

  // 2. 생성 + 검증
  assert.equal((await post('/campaigns', marketerH, {})).status, 400, 'name is required');
  assert.equal((await post('/campaigns', adminH, { name: 'x', currency: 'kr' })).status, 400);
  assert.equal((await post('/campaigns', adminH, { name: 'x', budget_total_minor: 12.5 })).status, 400, 'floats are rejected');
  assert.equal((await post('/campaigns', marketerH, { name: 'x', allowed_domains: ['localhost'] })).status, 400);
  assert.equal((await post('/campaigns', marketerH, { name: 'x', capabilities: ['ads'] })).status, 400);

  const product = await createProject(app, getDataSourceToken, mine.id, { name: 'product' });

  const sse = await openSseStream(port, marketerH.Authorization.slice('Bearer '.length));
  t.after(() => sse.close());

  const money = {
    currency: 'usd',
    budget_total_minor: '500000',
    budget_period: 'month',
    budget_period_minor: 200000,
    max_transaction_minor: 50000,
    payees: [{ name: 'Reddit Ads', ref: 'ads-acct-1' }],
  };
  const basics = {
    name: 'Launch week',
    project_id: product.id,
    product_brief: 'AWB — agents that run your tickets.',
    capabilities: ['community_post', 'analytics', 'paid_spend'],
    allowed_domains: ['https://awb.example.com/'],
    cycle_interval_ms: 3_600_000,
  };
  const moneyByManager = await post('/campaigns', marketerH, { ...basics, ...money });
  assert.equal(moneyByManager.status, 403, 'money settings need marketing.approve_spend, not just manage');
  assert.match(moneyByManager.body.error, /marketing\.approve_spend/);
  const created = await post('/campaigns', marketerH, basics);
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.budget_total_minor, 0, 'a manager-created campaign cannot spend until money is set by an approver');
  assert.equal((await patch(`/campaigns/${created.body.id}`, marketerH, { dual_approval_threshold_minor: 0 })).status, 403);
  assert.equal((await patch(`/campaigns/${created.body.id}`, adminH, money)).status, 403, 'admin permission cannot bypass ownership');
  await ds.getRepository('User').update(marketer.id, { permissions: JSON.stringify(['marketing.manage', 'marketing.approve_spend']) });
  const funded = await patch(`/campaigns/${created.body.id}`, marketerH, money);
  assert.equal(funded.status, 200, funded.text);
  const campaign = funded.body;
  assert.equal(campaign.account_id, mine.id, 'bound to the project\'s execution key');
  assert.equal(campaign.status, 'draft');
  assert.equal(campaign.currency, 'USD');
  assert.equal(campaign.budget_total_minor, 500000);
  assert.deepEqual(campaign.allowed_domains, ['awb.example.com']);
  assert.match(campaign.slug, /^launch-week-[0-9a-f]{4}$/);
  assert.ok(campaign.disclosure.length > 0, 'a default disclosure is always present');
  assert.equal(campaign.next_cycle_at, null, 'drafts are not scheduled');

  const frame = await sse.waitFor('marketing_update', (data) => {
    const d = typeof data === 'string' ? JSON.parse(data) : data;
    return d?.campaign_id === campaign.id && d?.action === 'created';
  }, 5000);
  assert.ok(frame, 'marketing_update reaches users');

  // Separate owners cannot read, edit or observe each other's campaigns.
  const foreign = await post('/campaigns', adminH, { name: 'Private admin campaign' });
  assert.equal(foreign.status, 201, foreign.text);
  const listed = await api('/campaigns', marketerH);
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(listed.body.map((c) => c.id), [campaign.id]);
  assert.equal((await api(`/campaigns/${foreign.body.id}`, marketerH)).status, 403);
  assert.equal((await patch(`/campaigns/${foreign.body.id}`, marketerH, { name: 'Hijack' })).status, 403);
  assert.equal((await api(`/campaigns/${campaign.id}`, adminH)).status, 403);
  assert.equal((await api('/campaigns', auth(marketer, other.id))).status, 403, 'a forged account hint is rejected');
  const foreignHost = await createAgent(app, getDataSourceToken, other.id, { name: 'foreign-host', type: 'claude', runtime: true });
  for (const field of ['agent_runtime', 'improvement_assignee']) {
    assert.equal((await patch(`/campaigns/${campaign.id}`, marketerH, { [field]: foreignHost.runtime_spec })).status, 400);
  }

  // 3. 상태 전이
  const noAgent = await post(`/campaigns/${campaign.id}/status`, marketerH, { status: 'active' });
  assert.equal(noAgent.status, 409, 'an agent is required before activation');
  const agent = await createAgent(app, getDataSourceToken, mine.id, { name: 'marketer-agent', type: 'claude', runtime: true });
  const withAgent = await patch(`/campaigns/${campaign.id}`, marketerH, { agent_runtime: agent.runtime_spec, goal: 'Get 100 signups' });
  assert.equal(withAgent.status, 200, withAgent.text);
  assert.match(withAgent.body.agent_key, /^rt-[0-9a-f]{16}$/);
  const active = await post(`/campaigns/${campaign.id}/status`, marketerH, { status: 'active' });
  assert.equal(active.status, 200, active.text);
  assert.ok(active.body.next_cycle_at, 'activation schedules the next cycle');
  const nextAt = new Date(active.body.next_cycle_at).getTime();
  assert.ok(nextAt > Date.now() + 3_500_000 && nextAt < Date.now() + 3_700_000, 'interval cadence counts from activation');
  assert.equal((await patch(`/campaigns/${campaign.id}`, marketerH, { agent_runtime: null })).status, 400,
    'an active campaign cannot lose its agent');
  const paused = await post(`/campaigns/${campaign.id}/status`, marketerH, { status: 'paused' });
  assert.equal(paused.body.next_cycle_at, null);
  assert.equal((await post(`/campaigns/${campaign.id}/status`, marketerH, { status: 'draft' })).status, 409);

  // 4. 감사 로그
  const audit = await api(`/campaigns/${campaign.id}/audit`, marketerH);
  assert.equal(audit.status, 200, audit.text);
  const actions = audit.body.map((e) => e.action);
  for (const action of ['campaign.created', 'campaign.updated', 'campaign.active', 'campaign.paused']) {
    assert.ok(actions.includes(action), `audit has ${action}: ${actions.join(',')}`);
  }
  const update = audit.body.find((e) => e.action === 'campaign.updated' && e.detail.changes?.agent_key);
  assert.ok(update, 'agent change is recorded with before/after');
  assert.equal(update.actor_type, 'user');
  assert.equal(update.actor_id, marketer.id);
  assert.ok(update.detail.text_changed.includes('goal'), 'long text records only that it changed');

  // 5. MCP
  const key = await createApiKey(app, getDataSourceToken, agent.id, { accountId: mine.id, label: 'mkt' });
  const client = new McpClient({ baseUrl: base, apiKey: key.raw_key });
  t.after(() => client.close().catch(() => {}));
  const mcpList = await client.callTool('list_marketing_campaigns', {});
  assert.ok(Array.isArray(mcpList), JSON.stringify(mcpList));
  assert.deepEqual(mcpList.map((c) => c.id), [campaign.id]);
  assert.equal((await client.callTool('get_marketing_campaign', { campaign_id: foreign.body.id })).isError, true);
  assert.equal((await client.callTool('list_marketing_campaigns', { account_id: other.id })).isError, true);
  const overview = await client.callTool('get_marketing_campaign', { campaign_id: campaign.id });
  assert.equal(overview.campaign.id, campaign.id);
  assert.ok(overview.rules.length >= 3);
  const missing = await client.callTool('get_marketing_campaign', { campaign_id: '00000000-0000-4000-8000-00000000dead' });
  assert.equal(missing.isError, true);

  await t.test('scoped creation links only the owning company and scopes both REST and MCP', async () => {
    const companies = ds.getRepository('BusinessCompany');
    const create = (name, account_id = mine.id) => companies.save({ name, account_id, campaign_ids: [] });
    const a = await create('Marketing A'), b = await create('Marketing B'), outside = await create('Other', other.id);
    const path = '/campaigns?company_id=' + a.id;
    assert.equal((await api(path, marketerH)).status, 403);
    await ds.getRepository('User').update(marketer.id, { permissions: JSON.stringify(['marketing.manage', 'business.manage']) });
    const selected = await post(path, marketerH, { name: 'Only A' });
    assert.equal(selected.status, 201);
    assert.deepEqual((await companies.findOneByOrFail({ id: a.id })).campaign_ids, [selected.body.id]);
    assert.deepEqual((await api(path, marketerH)).body.map(c => c.id), [selected.body.id]);
    assert.deepEqual((await api('/campaigns?company_id=' + b.id, marketerH)).body, []);
    assert.equal((await api('/campaigns/' + selected.body.id + '?company_id=' + b.id, marketerH)).status, 404);
    assert.equal((await api('/inbox?company_id=' + outside.id, marketerH)).status, 404);
    assert.equal((await post('/campaigns?company_id=' + outside.id, marketerH, { name: 'Forbidden' })).status, 404);
    assert.deepEqual((await client.callTool('list_marketing_campaigns', { company_id: a.id })).map(c => c.id), [selected.body.id]);
    assert.deepEqual(await client.callTool('list_marketing_campaigns', { company_id: b.id }), []);
  });

  // 삭제: 돈이 오간 적 없는 캠페인은 지울 수 있고, 감사 로그는 남는다.
  const removed = await api(`/campaigns/${campaign.id}`, marketerH, { method: 'DELETE' });
  assert.equal(removed.status, 200, removed.text);
  assert.equal((await api(`/campaigns/${campaign.id}`, marketerH)).status, 404);
  const kept = await ds.getRepository('MarketingAuditEvent').find({ where: { campaign_id: campaign.id } });
  assert.ok(kept.some((e) => e.action === 'campaign.deleted'), 'audit survives deletion');
});
