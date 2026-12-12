// 호스트 모델 목록 = 매니저가 **새 세션과 같은 경로로** 어댑터에 물은 목록(op `session_options` → ACP
// `session/options`). docs/agent-sessions.md "모델 목록" · host-models.service.ts 머리말.
//
// 2026-12-12: gpt-6.3-astra 가 모든 호스트에서 안 보였다. 원인은 여러 겹이었다 — Refresh 는 하트비트 목록만
// 바꿨고 그 위에 세션이 남긴 옛 목록이 이겼으며, 옛 어댑터로 뜬 세션이 그 옛 목록을 계속 다시 써 넣었다.
// 이 파일이 고정하는 것:
//   ① session_options 를 아는 매니저가 붙으면 서버가 바로 묻고, 그 답이 새 세션 · CLI 설정 · MCP 선택지다.
//   ② 살아 있는 세션이 보고한 목록은 호스트 목록을 바꾸지 않는다(그 세션의 것이다).
//   ③ 어댑터 · CLI · 매니저 버전이 바뀐 하트비트는 바로 다시 묻고, 그대로인 하트비트는 묻지 않는다.
//   ④ Refresh(force)는 무조건 다시 묻고, 화면의 자동 갱신은 오래되지 않은 목록을 다시 묻지 않는다.
//   ⑤ 실패하면 이전 목록을 두고 이유를 보이며, 같은 실행 파일로는 곧바로 되묻지 않는다.
//   ⑥ 어댑터가 session/options 를 모르면(unsupported) 그 CLI 만 예전처럼 세션 보고를 쓴다.
//   ⑦ 구버전 매니저(능력 없음)에는 묻지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { AgentSessionsService, resolveSessionSetting } from '../dist/modules/agent-sessions/agent-sessions.service.js';

process.env.AGENT_DEV_MODE = 'false';
process.env.ENCRYPTION_KEY ||= 'host-models-session-options-test-key';

const modelOption = (values) => ({
  config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: values[0],
  options: values.map((value) => ({ value, name: value.replace(/^gpt-/, 'GPT ') })),
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(url, init = {}) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: response.status, body, text };
}

async function waitFor(check, label, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for: ${label}`);
    await sleep(25);
  }
}

test('host model lists come from session_options probes, not from live sessions', async (t) => {
  const boot = await bootApp({ port: 0 });
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups) cleanup();
    await closeTestApp(boot.app);
  });
  const { getDataSourceToken, AuthService, activityEvents } = boot.modules;
  const ds = boot.app.get(getDataSourceToken());
  const base = `http://127.0.0.1:${boot.port}`;
  const user = await createUser(boot.app, getDataSourceToken, { name: 'catalog-owner', role: 'admin' });
  const account = await createAccount(boot.app, getDataSourceToken, 'catalog', { ownerUserId: user.id });
  await ds.getRepository('User').update(user.id, { permissions: JSON.stringify(['agent_sessions.use']) });
  const token = boot.app.get(AuthService).createSession(user.id);
  const userHeaders = { Authorization: `Bearer ${token}`, 'X-Account-Id': account.id, 'Content-Type': 'application/json' };
  const host = await createAgent(boot.app, getDataSourceToken, account.id, { name: 'catalog-host', type: 'manager' });
  const legacy = await createAgent(boot.app, getDataSourceToken, account.id, { name: 'legacy-host', type: 'manager' });
  const hostId = host.id;
  const keyHeaders = (id) => ({ 'X-Agent-Key': runtimeHostKeyForAgent(id), 'Content-Type': 'application/json' });

  // ── 매니저 흉내: session_options 에 답하고, 재열거 커맨드에 ack 한다 ───────────────────────
  const probes = [];
  const answers = {
    codex: { ok: true, result: { config_options: [modelOption(['gpt-6.3-astra', 'gpt-6.2-sol'])], adapter: { core: '/usr/local/bin/codex' } } },
    opencode: { ok: false, code: 'unsupported', error: 'The opencode ACP adapter does not answer session/options.' },
  };
  const onRequest = (payload) => {
    if (!payload?.request_id) return;
    if (payload.op === 'session_options') probes.push(structuredClone(payload));
    const answer = payload.op === 'session_options' ? answers[payload.cli] : { ok: true, result: {} };
    void call(`${base}/api/agent/sessions/rpc/${payload.request_id}`, {
      method: 'POST', headers: keyHeaders(payload.manager_id), body: JSON.stringify({ manager_id: payload.manager_id, ...answer }),
    });
  };
  activityEvents.on('agent_session_request', onRequest);
  cleanups.push(() => activityEvents.removeListener('agent_session_request', onRequest));
  const onCommand = (payload) => {
    if (payload?.command !== 'refresh_available_models' || !payload.command_id) return;
    void call(`${base}/api/agent-manager/command/ack`, {
      method: 'POST', headers: keyHeaders(hostId), body: JSON.stringify({ command_id: payload.command_id, status: 'ok', detail: 'refreshed' }),
    });
  };
  activityEvents.on('agent_manager_command', onCommand);
  cleanups.push(() => activityEvents.removeListener('agent_manager_command', onCommand));

  const adapters = (codexVersion) => [
    { cli: 'codex', package: '@agentclientprotocol/codex-acp', version: codexVersion, source: 'managed' },
    { cli: 'opencode', package: null, version: '1.18.0', source: 'builtin' },
  ];
  const heartbeat = async (id, over = {}) => {
    const response = await call(`${base}/api/agent/instance-heartbeat`, {
      method: 'POST', headers: keyHeaders(id), body: JSON.stringify({
        instance_id: `catalog-${id}`, agent_id: id, host_id: id, mode: 'manager', hostname: `catalog-${id.slice(0, 8)}`,
        plugin_version: '1.7.0', cli: 'mixed', cli_adapters: ['codex', 'opencode'], acp_session_clis: ['codex', 'opencode'],
        pid: 4242, started_at: new Date().toISOString(),
        manager_capabilities: ['session_options'],
        acp_adapters: adapters('2.14.0'),
        cli_versions: { codex: '0.177.1', opencode: '1.18.0' },
        available_models: { codex: ['heartbeat-scan-model'], opencode: ['opencode/heartbeat-scan'] },
        available_models_at: new Date().toISOString(),
        ...over,
      }),
    });
    assert.ok(response.status < 300, response.text);
  };
  const probeCount = (cli, id = hostId) => probes.filter((p) => p.cli === cli && p.manager_id === id).length;
  const snapshot = async () => {
    const response = await call(`${base}/api/agent-manager/hosts/${hostId}/models`, { headers: userHeaders });
    assert.equal(response.status, 200, response.text);
    return response.body;
  };

  // ① 붙자마자 묻는다 — 세션 CLI 각각, 이 호스트를 가진 계정으로.
  await heartbeat(hostId);
  await waitFor(() => probeCount('codex') === 1 && probeCount('opencode') === 1, 'both session CLIs probed on connect');
  const codexProbe = probes.find((p) => p.cli === 'codex');
  assert.equal(codexProbe.account_id, account.id);
  assert.equal(codexProbe.credential_id ?? null, null, 'no credential bound → the host login, like a new session');
  assert.ok('config_defaults' in codexProbe && 'runtime_profile' in codexProbe, 'the probe carries the new-session execution settings');

  const view = await waitFor(async () => {
    const current = await snapshot();
    return current.models?.codex?.includes('gpt-6.3-astra') ? current : null;
  }, 'probed codex list');
  assert.deepEqual(view.models.codex, ['gpt-6.3-astra', 'gpt-6.2-sol'], 'the probe answer replaces the heartbeat scan');
  assert.equal(view.labels.codex['gpt-6.3-astra'], 'GPT 6.3-astra');
  assert.equal(view.catalogs.codex.source, 'probe');
  assert.equal(view.catalogs.codex.stale, false);
  assert.equal(view.catalogs.codex.error, null);
  assert.deepEqual(view.catalogs.codex.adapter,
    { package: '@agentclientprotocol/codex-acp', version: '2.14.0', source: 'managed', core: '/usr/local/bin/codex' });

  const settings = await call(`${base}/api/agent-sessions/hosts/${hostId}/codex/settings`, { headers: userHeaders });
  assert.equal(settings.status, 200, settings.text);
  assert.deepEqual(settings.body.known_config_options.find((o) => o.category === 'model').options.map((o) => o.value),
    ['gpt-6.3-astra', 'gpt-6.2-sol'], 'new session and CLI settings offer the probed models');
  const sessions = boot.app.get(AgentSessionsService);
  const mcpChoices = await sessions.configOptionsFor(account.id, hostId, 'codex');
  assert.equal(resolveSessionSetting(mcpChoices, 'model', 'gpt-6.3-astra').value, 'gpt-6.3-astra', 'MCP open_session/update_session_settings accept it');

  // ② 옛 어댑터로 뜬 세션의 보고는 호스트 목록을 바꾸지 않는다.
  const reported = await call(`${base}/api/agent/sessions/${hostId}/codex/old-adapter-session`, {
    method: 'PATCH', headers: keyHeaders(hostId),
    body: JSON.stringify({ manager_id: hostId, status: 'ready', config_options: [modelOption(['gpt-6.2-sol', 'gpt-6.1'])] }),
  });
  assert.equal(reported.status, 200, reported.text);
  await sleep(100);
  assert.deepEqual((await snapshot()).models.codex, ['gpt-6.3-astra', 'gpt-6.2-sol'], 'a live session does not replace the host list');
  const row = await ds.getRepository('AgentSessionCliSetting').findOne({ where: { account_id: account.id, manager_id: hostId, cli: 'codex' } });
  assert.match(row.known_config_options, /gpt-6\.3-astra/);
  assert.equal(JSON.parse(row.known_config_meta).source, 'probe');

  // ③ 그대로인 하트비트는 묻지 않고, 어댑터가 바뀐 하트비트는 바로 다시 묻는다.
  await heartbeat(hostId);
  await sleep(150);
  assert.equal(probeCount('codex'), 1, 'an unchanged heartbeat does not re-probe');
  answers.codex = { ok: true, result: { config_options: [modelOption(['gpt-6.4-nova', 'gpt-6.3-astra', 'gpt-6.2-sol'])] } };
  await heartbeat(hostId, { acp_adapters: adapters('2.15.0') });
  await waitFor(() => probeCount('codex') === 2, 're-probe after an adapter update');
  assert.equal(probeCount('opencode'), 1, 'an unsupported adapter whose version did not change is not asked again');
  const updated = await waitFor(async () => {
    const current = await snapshot();
    return current.models.codex?.[0] === 'gpt-6.4-nova' ? current : null;
  }, 'list from the updated adapter');
  assert.equal(updated.catalogs.codex.adapter.version, '2.15.0');
  assert.equal(updated.catalogs.codex.adapter.core, null, 'no installed core in use → the adapter bundle');

  // ④ 자동 갱신은 새 목록을 다시 묻지 않고, Refresh(force)는 무조건 묻는다.
  const automatic = await call(`${base}/api/agent-manager/hosts/${hostId}/models/refresh`, { method: 'POST', headers: userHeaders, body: '{}' });
  assert.equal(automatic.status, 200, automatic.text);
  assert.equal(probeCount('codex'), 2, 'an automatic refresh leaves a fresh list alone');
  const forced = await call(`${base}/api/agent-manager/hosts/${hostId}/models/refresh`, {
    method: 'POST', headers: userHeaders, body: JSON.stringify({ force: true }),
  });
  assert.equal(forced.status, 200, forced.text);
  assert.equal(probeCount('codex'), 3, 'Refresh asks the adapter again');
  assert.deepEqual(forced.body.models.codex, ['gpt-6.4-nova', 'gpt-6.3-astra', 'gpt-6.2-sol'], 'and answers with the re-checked list');

  // ⑤ 실패: 이전 목록을 두고 이유를 보인다. 같은 실행 파일로는 곧바로 되묻지 않는다.
  answers.codex = { ok: false, code: 'manager_error', error: 'codex app-server exited before listing models' };
  await heartbeat(hostId, { acp_adapters: adapters('2.15.0'), cli_versions: { codex: '0.178.0', opencode: '1.18.0' } });
  await waitFor(() => probeCount('codex') === 4, 're-probe after a CLI update');
  const failed = await waitFor(async () => {
    const current = await snapshot();
    return current.catalogs.codex.error ? current : null;
  }, 'failure is visible');
  assert.deepEqual(failed.models.codex, ['gpt-6.4-nova', 'gpt-6.3-astra', 'gpt-6.2-sol'], 'the previous list stays');
  assert.match(failed.catalogs.codex.error, /app-server exited/);
  assert.equal(failed.catalogs.codex.stale, false, 'a failed re-check is not retried right away');
  await snapshot();
  await call(`${base}/api/agent-sessions/hosts/${hostId}/codex/settings`, { headers: userHeaders });
  await sleep(150);
  assert.equal(probeCount('codex'), 4, 'reads do not hammer a failing adapter');

  // ⑥ unsupported 인 CLI 는 세션 보고로 목록을 만든다(그 실행 파일 그대로인 동안).
  const opencodeReport = await call(`${base}/api/agent/sessions/${hostId}/opencode/opencode-session`, {
    method: 'PATCH', headers: keyHeaders(hostId),
    body: JSON.stringify({ manager_id: hostId, status: 'ready', config_options: [modelOption(['opencode/glm-5.3', 'opencode/big-pickle'])] }),
  });
  assert.equal(opencodeReport.status, 200, opencodeReport.text);
  const opencode = await waitFor(async () => {
    const current = await snapshot();
    return current.models.opencode?.[0] === 'opencode/glm-5.3' ? current : null;
  }, 'opencode list from its session');
  assert.deepEqual(opencode.models.opencode, ['opencode/glm-5.3', 'opencode/big-pickle']);
  assert.equal(opencode.catalogs.opencode.source, 'session');
  assert.equal(opencode.catalogs.opencode.unsupported, true, 'the screen can say why the list comes from sessions');
  assert.equal(opencode.catalogs.opencode.error, null, 'an adapter without session/options is not a failure to show');
  assert.equal(view.catalogs.codex.unsupported, false);

  // ⑦ 구버전 매니저에는 묻지 않는다.
  await heartbeat(legacy.id, { manager_capabilities: [] });
  await sleep(200);
  assert.equal(probeCount('codex', legacy.id) + probeCount('opencode', legacy.id), 0, 'old managers do not get session_options');
});
