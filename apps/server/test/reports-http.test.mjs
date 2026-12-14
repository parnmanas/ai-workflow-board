// Reports — docs/reports.md.
//
// 고정하는 것:
//   1. 메뉴: 주제 목록은 사용자마다 다르다 — 내 주제(owner)와 나에게 공유된 주제(edit/view)만, 관리자도 남의 주제는 못 본다.
//   2. 권한: 보기 = 설정 · 레포트 읽기, 편집 = 설정 변경 · 지금 실행(에이전트 변경은 소유자만), 삭제 · 공유 관리는 소유자만.
//      공유받지 않은 사용자에게 주제는 "없음"(404)이다. MCP 도 같은 규칙이다(호출 키의 계정 = 그 계정 소유자).
//   3. 실행: 레포트 행(running) → run_kind 'report' 방 + 작성 에이전트 + 지시문. 실행 중이면 다시 시작하지 않는다.
//      submit_report / fail_report 는 그 실행을 받은 에이전트만, 한 번만. 본문은 DB 에 남는다.
//   4. 알림: 새 레포트는 소유자와 공유받은 사용자에게(앱 이벤트 + 외부 채널, 앱 링크), 실패는 소유자에게만.
//   5. 스케줄: 커서를 먼저 옮겨 겹친 tick 은 no-op, 오래 돌면 timed out, Host 가 꺼져 있으면 잠시 기다렸다 실패로 남기고
//      다음 주기에 다시 한다. 일시정지한 주제는 돌지 않는다.
//
// 실행: node --test --test-force-exit test/reports-http.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createUser } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { ReportService } from '../dist/modules/reports/report.service.js';
import { RoomMessagingService } from '../dist/modules/chat-rooms/room-messaging.service.js';
import { AgentConnectivityRegistry } from '../dist/services/agent-connectivity.registry.js';
import { InstanceRegistryService } from '../dist/modules/agent-manager/instance-registry.service.js';
import { UserChannelDispatcherService } from '../dist/services/notification-providers/index.js';
import { activityEvents } from '../dist/services/activity.service.js';
import { TOOL_AUTHZ_TABLE } from '../dist/modules/mcp/shared/tool-authz-gate.js';

process.env.PORT = process.env.TEST_SERVER_PORT || '0';
process.env.AGENT_DEV_MODE = 'false';
process.env.REPORT_SCHEDULER_ENABLED = 'false';
delete process.env.REPORT_RUN_TIMEOUT_MS;
process.env.AWB_PUBLIC_URL = 'https://awb.example.test';

const REPORT_TOOLS = ['list_report_topics', 'get_report_topic', 'list_reports', 'get_report', 'submit_report', 'fail_report'];

test('Reports: per-user menus, owner/edit/view permissions, runs, MCP delivery, notifications and the schedule', { timeout: 240000 }, async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(() => closeTestApp(app));
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  const service = app.get(ReportService);
  const registry = app.get(AgentConnectivityRegistry);
  const base = `http://127.0.0.1:${port}`;

  const pushed = [];
  const dispatcher = app.get(UserChannelDispatcherService);
  dispatcher.dispatchForUser = async (userId, key, payload) => { pushed.push({ userId, key, payload }); return { sent: 1, failed: 0 }; };
  const events = [];
  const onEvent = (e) => events.push(e);
  activityEvents.on('report_update', onEvent);
  t.after(() => activityEvents.off('report_update', onEvent));

  const owner = await createUser(app, token, { name: 'rep-owner', role: 'user' });
  const editor = await createUser(app, token, { name: 'rep-editor', role: 'user' });
  const viewer = await createUser(app, token, { name: 'rep-viewer', role: 'user' });
  const stranger = await createUser(app, token, { name: 'rep-stranger', role: 'user' });
  const admin = await createUser(app, token, { name: 'rep-admin', role: 'admin' });
  const ownerAcc = await createAccount(app, token, 'rep-owner', { ownerUserId: owner.id });
  const editorAcc = await createAccount(app, token, 'rep-editor', { ownerUserId: editor.id });
  const viewerAcc = await createAccount(app, token, 'rep-viewer', { ownerUserId: viewer.id });
  const strangerAcc = await createAccount(app, token, 'rep-stranger', { ownerUserId: stranger.id });
  const accountOf = new Map([[owner.id, ownerAcc.id], [editor.id, editorAcc.id], [viewer.id, viewerAcc.id], [stranger.id, strangerAcc.id], [admin.id, null]]);
  const auth = app.get(modules.AuthService);
  const sessions = new Map([owner, editor, viewer, stranger, admin].map((u) => [u.id, auth.createSession(u.id)]));

  const api = async (user, path, { method = 'GET', body } = {}) => {
    const account = accountOf.get(user.id);
    const res = await fetch(`${base}/api/reports${path}`, {
      method,
      headers: { Authorization: `Bearer ${sessions.get(user.id)}`, 'Content-Type': 'application/json', ...(account ? { 'X-Account-Id': account } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed = null; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
  };
  const names = async (user) => (await api(user, '/topics')).body.topics.map((x) => `${x.name}:${x.access}`);

  const writer = await createAgent(app, token, ownerAcc.id, { name: 'rep-writer', type: 'claude', runtime: true });
  const hostId = writer.runtime_spec.manager_agent_id;
  const foreignAgent = await createAgent(app, token, strangerAcc.id, { name: 'rep-foreign', type: 'claude', runtime: true });

  // ── 1. 만들기 · 검증 ──
  const draft = { name: 'AI 뉴스', instructions: '지난 주기 이후의 AI 업계 소식을 요약해 줘. 출처 링크 포함.', schedule: { kind: 'daily', time: '09:00' }, agent_runtime: writer.runtime_spec };
  assert.equal((await api(owner, '/topics', { method: 'POST', body: { ...draft, name: '' } })).status, 400);
  assert.equal((await api(owner, '/topics', { method: 'POST', body: { ...draft, instructions: ' ' } })).status, 400);
  const foreignHost = await api(owner, '/topics', { method: 'POST', body: { ...draft, agent_runtime: foreignAgent.runtime_spec } });
  assert.equal(foreignHost.status, 400);
  assert.match(foreignHost.body.error, /owner's Runtime Hosts/);
  const tooOften = await api(owner, '/topics', { method: 'POST', body: { ...draft, schedule: { kind: 'cron', cron: '*/10 * * * *' } } });
  assert.equal(tooOften.status, 400);
  assert.match(tooOften.body.error, /at most once an hour/);
  // The writer hands the report in through AWB MCP: a CLI its host reports without it is refused up front.
  const instances = app.get(InstanceRegistryService);
  const capabilityReport = (nativeMcp) => [{ runtime_capabilities: { claude: { installed: true, healthy: true, version: null, reason: null, capabilities: { native_mcp: nativeMcp } } } }];
  const reportedMcp = t.mock.method(instances, 'listForAgent', (id) => (id === hostId ? capabilityReport(false) : []));
  const withoutMcp = await api(owner, '/topics', { method: 'POST', body: draft });
  assert.equal(withoutMcp.status, 400);
  assert.match(withoutMcp.body.error, /no AWB MCP connection/);
  assert.equal(withoutMcp.body.code, 'agent_without_mcp');
  reportedMcp.mock.restore();
  assert.equal((await api(owner, '/topics', { method: 'POST', body: { ...draft, run_timeout_minutes: 9 } })).status, 400);
  const created = await api(owner, '/topics', { method: 'POST', body: draft });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const topic = created.body;
  assert.equal(topic.access, 'owner');
  assert.equal(topic.run_timeout_minutes, null);
  const setTimeoutMinutes = (user, minutes) => api(user, `/topics/${topic.id}`, { method: 'PATCH', body: { run_timeout_minutes: minutes } });
  for (const value of [9, 1441, 10.5, '120', true, '']) assert.equal((await setTimeoutMinutes(owner, value)).status, 400);
  for (const value of [10, 1440, null]) assert.equal((await setTimeoutMinutes(owner, value)).body.run_timeout_minutes, value);
  assert.equal(topic.schedule.timezone, 'Asia/Seoul', 'Asia/Seoul by default');
  assert.equal(topic.schedule.time, '09:00');
  assert.equal(topic.account_id, ownerAcc.id);
  assert.equal(topic.agent_runtime.manager_agent_id, hostId);
  assert.match(topic.agent.label, /rep-writer/);
  const next = new Date(topic.next_run_at);
  assert.ok(next.getTime() > Date.now() && next.getUTCHours() === 0 && next.getUTCMinutes() === 0, `next run is 09:00 KST: ${topic.next_run_at}`);
  assert.equal(topic.link, `/assistant/reports/${topic.id}`);

  // ── 2. 메뉴는 사용자마다 ──
  assert.deepEqual(await names(owner), ['AI 뉴스:owner']);
  for (const u of [editor, viewer, stranger, admin]) assert.deepEqual(await names(u), [], `${u.name} sees nothing before sharing`);
  assert.equal((await api(admin, `/topics/${topic.id}`)).status, 404, 'an admin cannot open another person\'s topic');
  assert.equal((await api(stranger, `/topics/${topic.id}`)).status, 404);
  assert.equal((await api(stranger, `/topics/not-a-uuid`)).status, 404);

  // ── 3. 공유(소유자만) ──
  const candidates = (await api(owner, '/share-candidates')).body.users;
  assert.ok(candidates.some((u) => u.id === editor.id) && candidates.some((u) => u.id === viewer.id));
  assert.ok(!candidates.some((u) => u.id === owner.id), 'not yourself');
  assert.deepEqual(Object.keys(candidates[0]).sort(), ['avatar_url', 'id', 'name'], 'names only — no email or role');
  assert.equal((await api(owner, `/topics/${topic.id}/shares/${editor.id}`, { method: 'PUT', body: { permission: 'admin' } })).status, 400);
  assert.equal((await api(owner, `/topics/${topic.id}/shares/${owner.id}`, { method: 'PUT', body: { permission: 'view' } })).status, 400);
  assert.equal((await api(owner, `/topics/${topic.id}/shares/${randomUUID()}`, { method: 'PUT', body: { permission: 'view' } })).status, 404);
  assert.equal((await api(owner, `/topics/${topic.id}/shares/${editor.id}`, { method: 'PUT', body: { permission: 'view' } })).status, 200);
  const shared = await api(owner, `/topics/${topic.id}/shares/${editor.id}`, { method: 'PUT', body: { permission: 'edit' } });
  assert.deepEqual(shared.body.shares.map((s) => `${s.user_id}:${s.permission}`), [`${editor.id}:edit`], 'a second PUT changes the permission');
  await api(owner, `/topics/${topic.id}/shares/${viewer.id}`, { method: 'PUT', body: { permission: 'view' } });
  assert.equal((await api(editor, `/topics/${topic.id}/shares/${stranger.id}`, { method: 'PUT', body: { permission: 'view' } })).status, 403, 'editors cannot share');
  assert.equal((await api(viewer, `/topics/${topic.id}/shares/${stranger.id}`, { method: 'PUT', body: { permission: 'view' } })).status, 403);
  assert.equal((await api(stranger, `/topics/${topic.id}/shares/${stranger.id}`, { method: 'PUT', body: { permission: 'edit' } })).status, 404);
  assert.equal((await api(editor, `/topics/${topic.id}/shares`)).status, 403);
  assert.ok(events.some((e) => e.action === 'share_added' && e.user_id === viewer.id), 'the new reader\'s menu refreshes');

  assert.deepEqual(await names(editor), ['AI 뉴스:edit']);
  assert.deepEqual(await names(viewer), ['AI 뉴스:view']);
  assert.deepEqual(await names(stranger), []);
  assert.deepEqual(await names(admin), []);
  assert.equal((await api(owner, '/topics')).body.topics[0].share_count, 2);
  const asEditor = (await api(editor, `/topics/${topic.id}`)).body;
  assert.equal(asEditor.owner.id, owner.id);
  assert.equal(asEditor.agent_runtime, undefined, 'the agent spec (folder, credential) is the owner\'s');
  assert.equal(asEditor.account_id, undefined);

  // ── 4. 보기 / 편집 권한 ──
  assert.equal((await api(viewer, `/topics/${topic.id}`, { method: 'PATCH', body: { name: 'x' } })).status, 403);
  assert.equal((await api(viewer, `/topics/${topic.id}/run`, { method: 'POST' })).status, 403);
  assert.equal((await api(viewer, `/topics/${topic.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await api(viewer, `/topics/${topic.id}/reports`)).status, 200);
  const edited = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { name: 'AI 뉴스 주간', schedule: { kind: 'weekly', time: '08:00', weekdays: [1] } } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.name, 'AI 뉴스 주간');
  assert.equal(edited.body.schedule.kind, 'weekly');
  assert.equal(edited.body.schedule_label, 'every Mon at 08:00 (Asia/Seoul)');
  const agentChange = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_runtime: writer.runtime_spec } });
  assert.equal(agentChange.status, 403);
  assert.match(agentChange.body.error, /only the owner can change the agent/);

  // ── 4b. 편집자는 작성자의 CLI · 모델 · effort 를 바꾼다(호스트 · 폴더 · 로그인은 소유자의 것). 선택지는 주제를 통해 받는다 ──
  assert.equal((await api(viewer, `/topics/${topic.id}/agent-choices`)).status, 403, 'a viewer cannot pick for the writer');
  assert.equal((await api(stranger, `/topics/${topic.id}/agent-choices`)).status, 404);
  assert.equal((await api(viewer, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { effort: 'high' } } })).status, 403);
  const choices = await api(editor, `/topics/${topic.id}/agent-choices`);
  assert.equal(choices.status, 200, JSON.stringify(choices.body));
  assert.equal(choices.body.host.id, hostId);
  assert.deepEqual(choices.body.current, { cli: writer.runtime_spec.cli, model: writer.runtime_spec.model ?? null, effort: null });
  assert.ok(choices.body.clis.includes(writer.runtime_spec.cli));
  assert.equal(JSON.stringify(choices.body).includes(writer.runtime_spec.working_dir), false, 'no folder of the owner leaks');
  const tuned = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { model: 'opus', effort: 'xhigh' } } });
  assert.equal(tuned.status, 200, JSON.stringify(tuned.body));
  assert.deepEqual([tuned.body.agent.model, tuned.body.agent.effort], ['opus', 'xhigh']);
  assert.equal(tuned.body.agent_runtime, undefined);
  const storedSpec = async () => {
    const raw = (await ds.getRepository('ReportTopic').findOneBy({ id: topic.id })).agent_runtime;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  let stored = await storedSpec();
  assert.deepEqual([stored.manager_agent_id, stored.working_dir, stored.runtime_config.permission_mode, stored.runtime_config.extra.effort],
    [hostId, writer.runtime_spec.working_dir, writer.runtime_spec.runtime_config.permission_mode, 'xhigh'], 'only the model and effort moved');
  for (const [settings, error] of [
    [{ working_dir: '/tmp' }, /cli, model and effort only/],
    [{ model: '--dangerously-skip-permissions' }, /not a model id/],
    [{ effort: '--max' }, /not an effort level/],
    [{ cli: '' }, /cli must be/],
  ]) {
    const refused = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: settings } });
    assert.equal(refused.status, 400, JSON.stringify(settings));
    assert.match(refused.body.error, error);
  }
  // While the host is connected, an editor picks from what it offers.
  const realHostModels = service.hostModels;
  const realInstances = service.instances;
  service.instances = { listForAgent: () => [{ mode: 'manager', cli_adapters: ['claude', 'codex'], last_seen_at: new Date().toISOString() }] };
  service.hostModels = {
    modelsFor: (_host, cli) => (cli === 'claude' ? ['default', 'opus', 'haiku'] : ['gpt-6']),
    effortsFor: (_host, cli) => (cli === 'claude'
      ? { config_id: 'effort', models: { default: ['low', 'high', 'xhigh', 'max'], opus: ['low', 'high', 'xhigh', 'max'], haiku: [] }, default_model: 'default', labels: {}, default_value: 'default', coverage: 'all_models' }
      : null),
  };
  try {
    const notOffered = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { model: 'sonnet-9' } } });
    assert.equal(notOffered.status, 400);
    assert.match(notOffered.body.error, /not offered/);
    const noEffort = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { model: 'haiku' } } });
    assert.equal(noEffort.status, 400, 'keeping xhigh on a model without effort is refused');
    assert.match(noEffort.body.error, /takes no effort/);
    const levels = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { model: 'opus', effort: 'medium' } } });
    assert.equal(levels.status, 400);
    assert.match(levels.body.error, /low, high, xhigh, max/);
    assert.equal((await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { cli: 'gemini' } } })).status, 400, 'a CLI the host lacks');
    const haiku = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { model: 'haiku', effort: null } } });
    assert.equal(haiku.status, 200, JSON.stringify(haiku.body));
    // A new CLI starts from its defaults: the old CLI's model, effort, login and backend do not carry over.
    const codex = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_settings: { cli: 'codex' } } });
    assert.equal(codex.status, 200, JSON.stringify(codex.body));
    assert.deepEqual([codex.body.agent.cli, codex.body.agent.model, codex.body.agent.effort], ['codex', null, null]);
    stored = await storedSpec();
    assert.deepEqual([stored.credential_id, stored.cli_runtime_profile, stored.runtime_config.extra?.effort ?? null, stored.working_dir],
      [null, null, null, writer.runtime_spec.working_dir]);
  } finally {
    service.hostModels = realHostModels;
    service.instances = realInstances;
  }
  const restored = await api(owner, `/topics/${topic.id}`, { method: 'PATCH', body: { agent_runtime: writer.runtime_spec } });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal((await api(editor, `/topics/${topic.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await api(stranger, `/topics/${topic.id}`, { method: 'PATCH', body: { name: 'x' } })).status, 404);
  assert.equal((await api(stranger, `/topics/${topic.id}/run`, { method: 'POST' })).status, 404);

  // ── 5. 지금 실행 ──
  const offline = await api(owner, `/topics/${topic.id}/run`, { method: 'POST' });
  assert.equal(offline.status, 409);
  assert.match(offline.body.error, /offline/);
  assert.equal(offline.body.code, 'host_offline', 'the app says it in the reader\'s language by code');
  assert.equal(await ds.getRepository('Report').count(), 0, 'an offline host leaves no row');
  registry.noteConnected('reports-test-session', hostId);
  const run1 = await api(editor, `/topics/${topic.id}/run`, { method: 'POST' });
  assert.equal(run1.status, 201, JSON.stringify(run1.body));
  assert.equal(run1.body.status, 'running');
  assert.equal(run1.body.trigger_type, 'manual');
  assert.equal(run1.body.run_timeout_ms, 2 * 3600_000);
  assert.equal((await setTimeoutMinutes(viewer, 30)).status, 403);
  assert.equal(run1.body.room_id, undefined, 'the run room is the owner\'s');
  const row1 = await ds.getRepository('Report').findOneBy({ id: run1.body.id });
  assert.equal(row1.agent_id, writer.id, 'the run is addressed to the writer runtime');
  assert.equal(row1.triggered_by, editor.id);
  const room = await ds.getRepository('ChatRoom').findOneBy({ id: row1.room_id });
  assert.equal(room.run_kind, 'report');
  assert.equal(room.account_id, ownerAcc.id);
  const seated = (await ds.getRepository('ChatRoomParticipant').find({ where: { room_id: room.id } })).find((p) => p.participant_type === 'agent');
  assert.equal(seated.participant_id, writer.id);
  assert.equal(seated.runtime_spec.manager_agent_id, hostId);
  const prompt = (await ds.getRepository('ChatRoomMessage').find({ where: { room_id: room.id } })).find((m) => m.sender_type === 'user').content;
  assert.ok(prompt.includes(run1.body.id), 'the prompt carries the report id');
  assert.ok(prompt.includes('지난 주기 이후의 AI 업계 소식'), 'and the owner\'s instructions');
  assert.match(prompt, /submit_report/);
  assert.ok(prompt.includes(new Date(row1.started_at.getTime() + 2 * 3600_000).toISOString()));
  assert.match(prompt, /first report on this topic/);
  const busy = await api(owner, `/topics/${topic.id}/run`, { method: 'POST' });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /still being written/);
  assert.equal(busy.body.code, 'already_running');
  for (const u of [owner, editor, viewer]) assert.ok(events.some((e) => e.action === 'run_started' && e.user_id === u.id), `run_started reaches ${u.name}`);
  assert.ok(!events.some((e) => e.user_id === stranger.id));

  // ── 6. MCP: 제출은 그 실행의 에이전트만, 한 번만 ──
  const mcpFor = async (agent, accountId, label) => {
    const key = await createApiKey(app, token, agent.id, { accountId, label });
    const client = new McpClient({ baseUrl: base, apiKey: key.raw_key });
    t.after(() => client.close().catch(() => {}));
    return client;
  };
  const writerMcp = await mcpFor(writer, ownerAcc.id, 'rep-writer');
  const colleague = await createAgent(app, token, ownerAcc.id, { name: 'rep-colleague', type: 'codex', runtime: true });
  const colleagueMcp = await mcpFor(colleague, ownerAcc.id, 'rep-colleague');
  const foreignMcp = await mcpFor(foreignAgent, strangerAcc.id, 'rep-foreign');
  const body1 = '# AI 뉴스\n\n- 소식 하나 ([출처](https://example.com/a))\n- 소식 둘';
  const notMine = await colleagueMcp.callTool('submit_report', { report_id: run1.body.id, body_markdown: 'hijack' });
  assert.equal(notMine.isError, true);
  assert.match(JSON.stringify(notMine.error), /only the agent that was asked/);
  assert.equal((await foreignMcp.callTool('submit_report', { report_id: run1.body.id, body_markdown: 'hijack' })).isError, true);
  assert.equal((await writerMcp.callTool('submit_report', { report_id: run1.body.id, body_markdown: '   ' })).isError, true, 'an empty body is refused');
  pushed.length = 0;
  const submitted = await writerMcp.callTool('submit_report', { report_id: run1.body.id, title: '12월 둘째 주 AI 뉴스', summary: '두 가지 소식.', body_markdown: body1, model: 'claude-test' });
  assert.equal(submitted.status, 'succeeded', JSON.stringify(submitted));
  const again = await writerMcp.callTool('submit_report', { report_id: run1.body.id, body_markdown: 'again' });
  assert.equal(again.isError, true);
  assert.match(JSON.stringify(again.error), /already succeeded/);

  // ── 7. 저장 · 조회 ──
  const listed = (await api(viewer, `/topics/${topic.id}/reports`)).body;
  assert.equal(listed.reports.length, 1);
  assert.equal(listed.reports[0].title, '12월 둘째 주 AI 뉴스');
  assert.equal(listed.reports[0].model, 'claude-test');
  assert.equal(listed.reports[0].body, undefined, 'lists carry no body');
  const read = (await api(viewer, `/topics/${topic.id}/reports/${run1.body.id}`)).body;
  assert.equal(read.body, body1);
  assert.equal(read.status, 'succeeded');
  assert.ok(read.finished_at);
  assert.equal((await api(stranger, `/topics/${topic.id}/reports/${run1.body.id}`)).status, 404);
  const afterRun = (await api(owner, `/topics/${topic.id}`)).body;
  assert.equal(afterRun.last_status, 'succeeded');
  assert.equal(afterRun.last_report_id, run1.body.id);

  // ── 8. 알림: 소유자 + 공유받은 사용자, 앱 링크 ──
  const link = `https://awb.example.test/assistant/reports/${topic.id}?report=${run1.body.id}`;
  assert.deepEqual(pushed.map((p) => p.userId).sort(), [owner.id, editor.id, viewer.id].sort());
  for (const p of pushed) {
    assert.equal(p.key, 'notify_mention');
    assert.equal(p.payload.url, link);
    assert.match(p.payload.title, /AI 뉴스 주간/);
    assert.match(p.payload.body, /12월 둘째 주 AI 뉴스/);
  }
  const succeededEvents = events.filter((e) => e.action === 'report_succeeded');
  assert.deepEqual(succeededEvents.map((e) => e.user_id).sort(), [owner.id, editor.id, viewer.id].sort());
  assert.ok(succeededEvents.every((e) => e.report_id === run1.body.id && e.title && e.notification_id && e.account_id === undefined));

  // ── 9. MCP 읽기도 같은 규칙 ──
  const viewerAgent = await createAgent(app, token, viewerAcc.id, { name: 'rep-viewer-agent', type: 'claude', runtime: true });
  const viewerMcp = await mcpFor(viewerAgent, viewerAcc.id, 'rep-viewer-agent');
  const viaViewer = await viewerMcp.callTool('list_report_topics', {});
  assert.deepEqual(viaViewer.topics.map((x) => `${x.id}:${x.access}`), [`${topic.id}:view`]);
  assert.equal((await viewerMcp.callTool('get_report', { report_id: run1.body.id })).body, body1);
  assert.equal((await viewerMcp.callTool('list_reports', { topic_id: topic.id })).reports.length, 1);
  assert.equal((await writerMcp.callTool('get_report_topic', { topic_id: topic.id })).access, 'owner');
  assert.deepEqual((await foreignMcp.callTool('list_report_topics', {})).topics, []);
  assert.equal((await foreignMcp.callTool('get_report_topic', { topic_id: topic.id })).isError, true);
  assert.equal((await foreignMcp.callTool('get_report', { report_id: run1.body.id })).isError, true);
  for (const name of REPORT_TOOLS) assert.equal(TOOL_AUTHZ_TABLE[name], 'caller', name);

  assert.equal(TOOL_AUTHZ_TABLE.update_report_topic, 'full');
  const changeLimit = (client, minutes) => client.callTool('update_report_topic', { topic_id: topic.id, run_timeout_minutes: minutes });
  assert.equal((await changeLimit(viewerMcp, 240)).isError, true);
  assert.equal((await changeLimit(foreignMcp, 240)).isError, true);
  const editorAgent = await createAgent(app, token, editorAcc.id, { name: 'rep-editor-agent', type: 'claude', runtime: true });
  const editorMcp = await mcpFor(editorAgent, editorAcc.id, 'rep-editor-agent');
  assert.equal((await changeLimit(editorMcp, 60)).run_timeout_minutes, 60);
  const changed = await changeLimit(writerMcp, 240);
  assert.equal(changed.run_timeout_minutes, 240);
  assert.equal(changed.next_run_at, afterRun.next_run_at);
  assert.equal((await viewerMcp.callTool('get_report_topic', { topic_id: topic.id })).run_timeout_minutes, 240);
  assert.equal((await writerMcp.callTool('list_report_topics', {})).topics[0].run_timeout_minutes, 240);

  // ── 9b. 리포터 대화: 묻는 사람의 에이전트가 답한다 — 소유자는 작성자, 공유받은 사람은 자기 Runtime Host 의 에이전트 ──
  const conv = (user, path = '', init) => api(user, `/topics/${topic.id}/reports/${run1.body.id}/conversation${path}`, init);
  const roomMessages = async (roomId) => ds.getRepository('ChatRoomMessage').find({ where: { room_id: roomId }, order: { created_at: 'ASC' } });
  const ownerFresh = await conv(owner);
  assert.equal(ownerFresh.status, 200, JSON.stringify(ownerFresh.body));
  assert.deepEqual([ownerFresh.body.conversation, ownerFresh.body.needs_agent, ownerFresh.body.agent.source], [null, false, 'writer']);
  assert.match(ownerFresh.body.agent.label, /rep-writer/);
  const ownerAsk = await conv(owner, '/messages', { method: 'POST', body: { text: '소식 하나의 출처는 어디야?', reading: { unit: 2, total: 3, text: '소식 하나 출처' } } });
  assert.equal(ownerAsk.status, 201, JSON.stringify(ownerAsk.body));
  assert.equal(ownerAsk.body.message.text, '소식 하나의 출처는 어디야?', 'the screen shows what was asked, not the context');
  const ownerConv = await ds.getRepository('ReportConversation').findOneBy({ id: ownerAsk.body.conversation.id });
  assert.deepEqual([ownerConv.report_id, ownerConv.user_id, ownerConv.account_id, ownerConv.agent_id], [run1.body.id, owner.id, ownerAcc.id, writer.id]);
  const qaRoom = await ds.getRepository('ChatRoom').findOneBy({ id: ownerConv.room_id });
  assert.deepEqual([qaRoom.run_kind, qaRoom.account_id], ['report_chat', ownerAcc.id]);
  const qaSeats = await ds.getRepository('ChatRoomParticipant').find({ where: { room_id: qaRoom.id } });
  assert.deepEqual(qaSeats.map((s) => `${s.participant_type}:${s.participant_id}`).sort(), [`agent:${writer.id}`, `user:${owner.id}`].sort());
  const firstQuestion = (await roomMessages(qaRoom.id)).find((m) => m.sender_type === 'user').content;
  assert.ok(firstQuestion.includes(body1), 'the first question carries the report');
  assert.ok(firstQuestion.includes('지난 주기 이후의 AI 업계 소식'), 'and the topic\'s instructions');
  assert.match(firstQuestion, /paragraph 2 of 3: "소식 하나 출처"/, 'and where the listener stopped');
  assert.match(firstQuestion, /send_chat_room_message/);
  assert.match(firstQuestion, /\[\[resume\]\]/);
  assert.match(firstQuestion, /my guess|guess/i, 'facts and guesses are kept apart');
  assert.ok(firstQuestion.trimEnd().endsWith('소식 하나의 출처는 어디야?'));
  const roomList = await fetch(`${base}/api/chat-rooms`, { headers: { Authorization: `Bearer ${sessions.get(owner.id)}`, 'X-Account-Id': ownerAcc.id } }).then((r) => r.json());
  const listedRooms = Array.isArray(roomList) ? roomList : (roomList.rooms ?? roomList.items ?? []);
  assert.ok(!listedRooms.some((r) => r.id === qaRoom.id), 'the Q&A room stays out of the chat list');
  // The answer arrives as the writer's room message; a follow-up carries one short line, not the report again.
  await app.get(RoomMessagingService).sendMessage(qaRoom.id, ownerAcc.id, 'agent', writer.id, 'rep-writer', '레포트에 따르면 example.com 입니다. [[resume]]');
  await conv(owner, '/messages', { method: 'POST', body: { text: '고마워, 하나 더' } });
  const ownerView = await conv(owner);
  assert.deepEqual(ownerView.body.messages.map((m) => `${m.role}:${m.text}`), [
    'user:소식 하나의 출처는 어디야?', 'agent:레포트에 따르면 example.com 입니다. [[resume]]', 'user:고마워, 하나 더',
  ]);
  assert.ok(ownerView.body.waiting_since, 'the last question waits for its answer');
  const followUp = (await roomMessages(qaRoom.id)).filter((m) => m.sender_type === 'user').at(-1).content;
  assert.ok(!followUp.includes(body1), 'a follow-up does not repeat the report');
  assert.ok(followUp.includes(run1.body.id));

  // A viewer reads and talks, but never prompts the owner's writer: they choose an agent on their own host.
  const viewerFresh = await conv(viewer);
  assert.equal(viewerFresh.status, 200);
  assert.deepEqual([viewerFresh.body.conversation, viewerFresh.body.messages, viewerFresh.body.needs_agent], [null, [], true], 'the owner\'s conversation is the owner\'s');
  const noAgent = await conv(viewer, '/messages', { method: 'POST', body: { text: '이거 무슨 뜻이야?' } });
  assert.equal(noAgent.status, 409);
  assert.equal(noAgent.body.code, 'conversation_agent_required');
  const notYours = await conv(viewer, '/messages', { method: 'POST', body: { text: '이거 무슨 뜻이야?', agent_runtime: writer.runtime_spec } });
  assert.equal(notYours.status, 400, 'the owner\'s writer is not the viewer\'s to prompt');
  assert.equal(notYours.body.code, 'conversation_agent_not_yours');
  assert.equal((await conv(viewer, '/messages', { method: 'POST', body: { text: '이거?', agent_runtime: foreignAgent.runtime_spec } })).body.code, 'conversation_agent_not_yours');
  const viewerHost = viewerAgent.runtime_spec.manager_agent_id;
  const viewerOffline = await conv(viewer, '/messages', { method: 'POST', body: { text: '이거 무슨 뜻이야?', agent_runtime: viewerAgent.runtime_spec } });
  assert.equal(viewerOffline.status, 409);
  assert.equal(viewerOffline.body.code, 'host_offline');
  registry.noteConnected('reports-test-viewer-host', viewerHost);
  const viewerAsk = await conv(viewer, '/messages', { method: 'POST', body: { text: '이거 무슨 뜻이야?', agent_runtime: viewerAgent.runtime_spec } });
  assert.equal(viewerAsk.status, 201, JSON.stringify(viewerAsk.body));
  const viewerConv = await ds.getRepository('ReportConversation').findOneBy({ id: viewerAsk.body.conversation.id });
  assert.deepEqual([viewerConv.account_id, viewerConv.agent_id], [viewerAcc.id, viewerAgent.id], 'the viewer\'s own account and agent');
  const viewerRoom = await ds.getRepository('ChatRoom').findOneBy({ id: viewerConv.room_id });
  assert.deepEqual([viewerRoom.run_kind, viewerRoom.account_id], ['report_chat', viewerAcc.id]);
  assert.ok((await roomMessages(viewerRoom.id))[0].content.includes(body1), 'reading is enough to talk about the report');
  // Conversations are private to the asker; the chosen agent is remembered for the topic.
  assert.equal((await conv(owner)).body.messages.length, 3, 'the owner does not see the viewer\'s questions');
  assert.deepEqual((await conv(viewer)).body.messages.map((m) => m.text), ['이거 무슨 뜻이야?']);
  assert.equal((await conv(viewer)).body.agent.source, 'conversation');
  // Another edition of the topic: the viewer's agent is remembered from their conversation about this one.
  const reportRepo = ds.getRepository('Report');
  const { id: _firstId, created_at: _created, ...firstRest } = await reportRepo.findOneBy({ id: run1.body.id });
  const twin = await reportRepo.save(reportRepo.create({ ...firstRest, room_id: null }));
  const twinConv = (user) => api(user, `/topics/${topic.id}/reports/${twin.id}/conversation`);
  const remembered = await twinConv(viewer);
  assert.deepEqual([remembered.body.conversation, remembered.body.needs_agent, remembered.body.agent.source], [null, false, 'previous']);
  assert.match(remembered.body.agent.label, /rep-viewer-agent/);
  // Forgetting the conversation forgets the choice with it.
  assert.equal((await conv(viewer, '', { method: 'DELETE' })).body.deleted, true);
  assert.equal((await twinConv(viewer)).body.needs_agent, true);
  assert.equal((await conv(viewer, '', { method: 'DELETE' })).body.deleted, false);
  // Talking about a report changes nothing about the topic: the viewer still cannot edit it.
  assert.equal((await api(viewer, `/topics/${topic.id}`, { method: 'PATCH', body: { instructions: 'x' } })).status, 403);
  // The editor, too, uses their own agent (editing settings is not prompting the owner's agent).
  assert.equal((await conv(editor)).body.needs_agent, true);
  // Strangers, other reports of other topics, and unfinished reports.
  assert.equal((await conv(stranger)).status, 404);
  assert.equal((await conv(stranger, '/messages', { method: 'POST', body: { text: 'hi' } })).status, 404);
  assert.equal((await api(owner, `/topics/${topic.id}/reports/${randomUUID()}/conversation`)).status, 404);
  assert.equal((await conv(owner, '/messages', { method: 'POST', body: { text: '   ' } })).status, 400);
  assert.equal((await conv(owner, '/messages', { method: 'POST', body: { text: 'x'.repeat(4001) } })).status, 400);

  // ── 10. 실패: 소유자에게만 알리고, 읽는 사람의 목록은 갱신 ──
  const run2 = (await api(owner, `/topics/${topic.id}/run`, { method: 'POST' })).body;
  assert.equal(run2.run_timeout_ms, 240 * 60_000);
  assert.equal((await setTimeoutMinutes(editor, 15)).body.run_timeout_minutes, 15);
  const runs = ds.getRepository('Report');
  await runs.update({ id: run2.id }, { started_at: new Date(Date.now() - 3 * 3600_000) });
  assert.equal((await api(owner, `/topics/${topic.id}/run`, { method: 'POST' })).status, 409, 'the original four-hour window still applies');
  assert.deepEqual((await service.runOnce()).timed_out, []);
  const messages = ds.getRepository('ChatRoomMessage');
  await messages.save(messages.create({
    room_id: run2.room_id, account_id: ownerAcc.id, sender_type: 'agent', sender_id: writer.id, type: 'progress', content: '_📋 awb:submit\\_report — private_',
  }));
  const diagnostic = await writerMcp.callTool('get_report', { report_id: run2.id });
  assert.equal(diagnostic.last_writer_activity.type, 'progress');
  assert.equal(diagnostic.last_writer_activity.last_submission_at, diagnostic.last_writer_activity.at);
  assert.ok(!JSON.stringify(diagnostic).includes('private'));
  assert.equal((await viewerMcp.callTool('get_report', { report_id: run2.id })).last_writer_activity, undefined);
  const tooEarly = await api(owner, `/topics/${topic.id}/reports/${run2.id}/conversation/messages`, { method: 'POST', body: { text: '어때?' } });
  assert.equal(tooEarly.status, 409, 'nothing to talk about while the report is being written');
  assert.equal(tooEarly.body.code, 'report_not_ready');
  const prompt2 = (await ds.getRepository('ChatRoomMessage').find({ where: { room_id: (await ds.getRepository('Report').findOneBy({ id: run2.id })).room_id } })).find((m) => m.sender_type === 'user').content;
  assert.match(prompt2, /## Previous report/);
  assert.ok(prompt2.includes('두 가지 소식.'), 'the previous summary is carried over');
  pushed.length = 0;
  events.length = 0;
  const failed = await writerMcp.callTool('fail_report', { report_id: run2.id, reason: '뉴스 사이트에 접근할 수 없음' });
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.deepEqual(pushed.map((p) => p.userId), [owner.id]);
  assert.match(pushed[0].payload.body, /접근할 수 없음/);
  assert.deepEqual(events.filter((e) => e.action === 'report_failed').map((e) => e.user_id), [owner.id]);
  assert.deepEqual(events.filter((e) => e.action === 'report_finished').map((e) => e.user_id).sort(), [editor.id, viewer.id].sort());
  assert.ok(events.filter((e) => e.action === 'report_finished').every((e) => e.title === undefined));
  assert.equal((await api(viewer, `/topics/${topic.id}/reports/${run2.id}`)).body.error, '뉴스 사이트에 접근할 수 없음');

  // A host that later reports the CLI without AWB MCP: "Run now" says so before writing anything, and a
  // scheduled run is recorded as failed at once instead of waiting for the timeout.
  const lostMcp = t.mock.method(instances, 'listForAgent', (id) => (id === hostId ? capabilityReport(false) : []));
  const reportsBefore = await ds.getRepository('Report').count();
  const refused = await api(owner, `/topics/${topic.id}/run`, { method: 'POST' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /no AWB MCP connection/);
  assert.equal(refused.body.code, 'agent_without_mcp');
  assert.equal(await ds.getRepository('Report').count(), reportsBefore, 'no row for a run that could not deliver');
  lostMcp.mock.restore();

  // ── 11. 스케줄 ──
  const topicRepo = ds.getRepository('ReportTopic');
  const now = new Date();
  await topicRepo.update({ id: topic.id }, { next_run_at: new Date(now.getTime() - 60_000) });
  const tick1 = await service.runOnce(now);
  assert.equal(tick1.started.length, 1);
  assert.deepEqual((await service.runOnce(now)).started, [], 'an overlapping tick is a no-op (the cursor moved first)');
  const scheduled = await ds.getRepository('Report').findOneBy({ id: tick1.started[0] });
  assert.equal(scheduled.trigger_type, 'schedule');
  assert.equal(scheduled.status, 'running');
  const cursor = (await topicRepo.findOneBy({ id: topic.id })).next_run_at;
  assert.ok(new Date(cursor).getTime() > now.getTime(), 'next occurrence is in the future');
  assert.equal(new Date(cursor).getUTCDay(), 0, 'Mon 08:00 KST is Sunday 23:00 UTC');
  assert.equal(scheduled.run_timeout_ms, 15 * 60_000);
  assert.equal((await changeLimit(writerMcp, null)).run_timeout_minutes, null);
  await runs.update({ id: scheduled.id }, { started_at: new Date(now.getTime() - 15 * 60_000) });
  const tick2 = await service.runOnce(now);
  assert.deepEqual(tick2.timed_out, [scheduled.id]);
  const timedOut = await ds.getRepository('Report').findOneBy({ id: scheduled.id });
  assert.equal(timedOut.status, 'failed');
  assert.match(timedOut.error, /within 15 minutes/);

  // Simulate a different server default, then a restart with the original default.
  const original = service.runTimeoutMs;
  service.runTimeoutMs = 75 * 60_000;
  const inherited = (await api(owner, `/topics/${topic.id}/run`, { method: 'POST' })).body;
  service.runTimeoutMs = original;
  assert.equal(inherited.run_timeout_ms, 75 * 60_000);
  await runs.update({ id: inherited.id }, { started_at: new Date(now.getTime() - 76 * 60_000) });
  const replacement = await api(owner, `/topics/${topic.id}/run`, { method: 'POST' });
  assert.equal(replacement.status, 201);
  assert.match((await runs.findOneBy({ id: inherited.id })).error, /within 75 minutes/);
  await runs.update({ id: replacement.body.id }, { run_timeout_ms: null, started_at: new Date(now.getTime() - 2 * 3600_000) });
  assert.deepEqual((await service.runOnce(now)).timed_out, [replacement.body.id], 'pre-migration rows inherit the server timeout');
  assert.match((await runs.findOneBy({ id: replacement.body.id })).error, /within 2 hours/);
  // A real manager exit notice ends the wait without disclosing CLI output.
  const dead = (await api(owner, `/topics/${topic.id}/run`, { method: 'POST' })).body;
  const notice = {
    room_id: dead.room_id, account_id: ownerAcc.id, sender_type: 'agent', sender_id: writer.id, type: 'message',
    content: '⚠️ Agent가 응답하지 못했습니다 (cli=codex, exit code 1).\n\nLast CLI output:\n401 Unauthorized private details',
  };
  await messages.save(messages.create({ ...notice, sender_id: colleague.id }));
  await messages.save(messages.create({ ...notice, type: 'progress' }));
  await messages.save(messages.create({ ...notice, content: '_⚠️ 웹 검색 실패_' }));
  await service.runOnce();
  assert.equal((await runs.findOneBy({ id: dead.id })).status, 'running');
  await messages.save(messages.create(notice));
  assert.deepEqual((await service.runOnce()).timed_out, []);
  const stopped = await runs.findOneBy({ id: dead.id });
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.error, /exit code 1, authentication or access error/);
  assert.doesNotMatch(stopped.error, /private details/);
  const activity = (await writerMcp.callTool('get_report', { report_id: dead.id })).last_writer_activity;
  assert.equal(activity.cli_exit_code, '1');
  assert.equal(activity.cli_failure, 'authentication or access error');
  assert.equal(activity.auth_error, 'unauthorized');
  // Only editors may cancel, and cancellation races late delivery on the same row.
  const nextRun = () => topicRepo.findOneBy({ id: topic.id }).then(t => t.next_run_at.toISOString());
  const beforeStop = await nextRun();
  const start = async () => {
    const result = await api(owner, `/topics/${topic.id}/run`, { method: 'POST' });
    assert.equal(result.status, 201);
    return result.body;
  };
  const cancel = (user, id) => api(user, `/topics/${topic.id}/reports/${id}/stop`, { method: 'POST' });
  const dispatches = [];
  const capture = event => dispatches.push(event);
  activityEvents.on('chat_room_message', capture);
  const legacy = await start();
  activityEvents.off('chat_room_message', capture);
  assert.ok(dispatches.some(event => event.report_id === legacy.id && event.room_id === legacy.room_id && event.sender_id === 'system'));
  await app.get(RoomMessagingService).sendMessage(legacy.room_id, ownerAcc.id, 'agent', writer.id, 'Writer',
    "⚠️ Agent 실행 턴이 실패했습니다 (cli=claude). You've hit your weekly limit · resets 12/16 09:00");
  for (let i = 0; i < 80 && (await runs.findOneBy({ id: legacy.id })).status === 'running'; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.match((await runs.findOneBy({ id: legacy.id })).error, /사용 한도.*12\/16 09:00/);
  const calls = [];
  const stopCommand = t.mock.method(service.commands, 'stopChatSession', async (...args) => {
    calls.push(args);
    return { ok: true, reason: 'stopped' };
  });
  const writing = await start();
  assert.equal((await cancel(viewer, writing.id)).status, 403);
  assert.equal((await cancel(stranger, writing.id)).status, 404);
  const stopArgs = { topic_id: topic.id, report_id: writing.id };
  assert.equal(TOOL_AUTHZ_TABLE.stop_report, 'full');
  assert.equal((await viewerMcp.callTool('stop_report', stopArgs)).isError, true);
  assert.equal(calls.length, 0);
  const cancelled = await cancel(editor, writing.id);
  assert.equal(cancelled.body.status, 'cancelled');
  assert.equal(cancelled.body.cancelled_by, editor.id);
  assert.equal(cancelled.body.cancelled_at, cancelled.body.finished_at);
  assert.ok(cancelled.body.cancelled_at && cancelled.body.stop_confirmed);
  assert.equal(calls[0][0], hostId);
  assert.deepEqual(calls[0][1], { room_id: writing.room_id, agent_id: writer.id });
  assert.equal(calls[0][2].accountId, ownerAcc.id);
  assert.equal((await cancel(owner, writing.id)).status, 409);
  assert.equal(calls.length, 1);
  const late = await writerMcp.callTool('submit_report', { report_id: writing.id, body_markdown: 'late' });
  assert.equal(late.isError, true);
  assert.match(JSON.stringify(late.error), /already cancelled/);
  assert.equal((await runs.findOneBy({ id: writing.id })).body, '');
  assert.equal(await nextRun(), beforeStop);
  assert.equal((await topicRepo.findOneBy({ id: topic.id })).last_status, 'cancelled');
  const againWriting = await start();
  const viaMcp = await editorMcp.callTool('stop_report', { ...stopArgs, report_id: againWriting.id });
  assert.equal(viaMcp.status, 'cancelled');
  assert.ok(viaMcp.cancelled_by);
  stopCommand.mock.restore();

  // Real manager HTTP status ingress. No scheduler tick anywhere in these cases.
  const hostKey = await createApiKey(app, token, hostId, { accountId: ownerAcc.id, label: 'report-host' });
  const wrongHost = await createApiKey(app, token, colleague.id, { accountId: ownerAcc.id, label: 'other-host' });
  const turn = (run, status, key = hostKey) => fetch(`${base}/api/agent/chat-rooms/${run.room_id}/session-status`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Key': key.raw_key },
    body: JSON.stringify({ agent_id: writer.id, report_turn: { report_id: run.id, status, reset: '12/16 09:00' } }),
  });
  assert.equal((await (await turn(writing, 'completed')).json()).status, 'cancelled');
  for (const [status, expected] of [
    ['usage_limit', /사용 한도.*12\/16 09:00/], ['failed', /실행 오류/], ['auth_failure', /인증/],
    ['interrupted', /중단/], ['missing', /찾거나 시작/], ['completed', /저장하지 않고/],
    ['acp_internal_error', /-32603/], ['acp_request_error', /-32003/],
  ]) {
    const run = await start();
    assert.equal((await turn(run, status, wrongHost)).status, 403);
    assert.equal((await (await turn(run, 'started')).json()).status, 'running');
    assert.equal((await turn(run, status)).status, 201);
    const row = await runs.findOneBy({ id: run.id });
    assert.equal(row.status, 'failed');
    assert.match(row.error, expected);
    assert.equal((await topicRepo.findOneBy({ id: topic.id })).last_status, 'failed');
    await turn(run, 'completed');
    assert.equal((await runs.findOneBy({ id: run.id })).error, row.error);
  }
  const current = { mode: 'manager', account_id: ownerAcc.id, agent_id: hostId, instance_id: randomUUID() };
  const instance = t.mock.method(service.commands, 'resolveLiveManagerInstance', () => current);
  const interrupted = await start();
  const registration = () => activityEvents.emit('agent_instance_update', { action: 'registered', instance: { ...current } });
  registration();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await runs.findOneBy({ id: interrupted.id })).status, 'running', 'a reconnect is not a restart');
  current.instance_id = randomUUID();
  registration();
  for (let i = 0; i < 80 && (await runs.findOneBy({ id: interrupted.id })).status === 'running'; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.match((await runs.findOneBy({ id: interrupted.id })).error, /재시작/);
  instance.mock.restore();

  // Host 가 꺼져 있으면 잠시 기다렸다가 실패로 남기고, 다음 주기로 넘어간다.
  registry.noteDisconnected('reports-test-session');
  await topicRepo.update({ id: topic.id }, { next_run_at: new Date(now.getTime() - 60_000) });
  const tick3 = await service.runOnce(now);
  assert.deepEqual(tick3.deferred, [topic.id]);
  assert.deepEqual(tick3.started, []);
  const later = new Date(now.getTime() + 11 * 60_000);
  const tick4 = await service.runOnce(later);
  assert.equal(tick4.started.length, 1);
  const offlineRun = await ds.getRepository('Report').findOneBy({ id: tick4.started[0] });
  assert.equal(offlineRun.status, 'failed');
  assert.match(offlineRun.error, /offline/);
  assert.ok(new Date((await topicRepo.findOneBy({ id: topic.id })).next_run_at).getTime() > later.getTime(), 'the next occurrence tries again');
  registry.noteConnected('reports-test-session', hostId);
  // A scheduled run whose CLI the host reports without AWB MCP fails at once, with the reason, not after the timeout.
  const noMcpTick = t.mock.method(instances, 'listForAgent', (id) => (id === hostId ? capabilityReport(false) : []));
  await topicRepo.update({ id: topic.id }, { next_run_at: new Date(later.getTime() - 60_000) });
  const tick5 = await service.runOnce(later);
  assert.equal(tick5.started.length, 1);
  const noMcpRun = await ds.getRepository('Report').findOneBy({ id: tick5.started[0] });
  assert.equal(noMcpRun.status, 'failed');
  assert.match(noMcpRun.error, /Could not start the agent: claude on this Runtime Host has no AWB MCP connection/);
  noMcpTick.mock.restore();

  // 일시정지(편집 권한) → 스케줄러가 건너뛴다. 다시 켜면 앞으로의 다음 시각부터.
  const paused = await api(editor, `/topics/${topic.id}`, { method: 'PATCH', body: { enabled: false } });
  assert.equal(paused.body.enabled, false);
  assert.equal(paused.body.next_run_at, null);
  assert.deepEqual((await service.runOnce(new Date(now.getTime() + 8 * 86400_000))).started, []);
  const resumed = await api(owner, `/topics/${topic.id}`, { method: 'PATCH', body: { enabled: true } });
  assert.ok(new Date(resumed.body.next_run_at).getTime() > Date.now());
  assert.equal((await api(owner, `/topics/${topic.id}`, { method: 'PATCH', body: { enabled: 'yes' } })).status, 400);

  // 목록 페이지
  const page = (await api(owner, `/topics/${topic.id}/reports?limit=2`)).body;
  assert.equal(page.reports.length, 2);
  assert.equal(page.has_more, true);

  // ── 12. 공유 해제 · 삭제 ──
  await api(owner, `/topics/${topic.id}/shares/${viewer.id}`, { method: 'DELETE' });
  assert.deepEqual(await names(viewer), []);
  assert.equal((await api(viewer, `/topics/${topic.id}`)).status, 404);
  assert.equal((await api(viewer, `/topics/${topic.id}/reports/${run1.body.id}/conversation`)).status, 404, 'no access, no conversation');
  events.length = 0;
  assert.equal((await api(owner, `/topics/${topic.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(await ds.getRepository('Report').countBy({ topic_id: topic.id }), 0);
  assert.equal(await ds.getRepository('ReportTopicShare').countBy({ topic_id: topic.id }), 0);
  assert.equal(await ds.getRepository('ReportConversation').countBy({ topic_id: topic.id }), 0, 'conversations go with the topic');
  assert.deepEqual(await names(editor), []);
  assert.ok(events.some((e) => e.action === 'topic_deleted' && e.user_id === editor.id));
});
