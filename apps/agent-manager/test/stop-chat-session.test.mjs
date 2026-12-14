// `stop_chat_session` — the server stops the previous attempt of a mission step
// before it runs the step again (docs/orchestration.md "step 재실행").
//
// It must end only what the identity runs for that one room: a runtime
// identity is (cli, folder, credential), so the mission's orchestrator, sibling
// steps and tickets in the same project folder share it, and stop_agent would
// take all of them down. Context and secrets stay — the server re-applies the
// runtime with spawn_agent right after.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AWB_AGENT_MANAGER_HOME = mkdtempSync(join(tmpdir(), 'awb-stop-chat-session-'));

const { AgentManagerCommandHandler } = await import('../dist/lib/agent-manager-commands.js');
const { ChatSessionManager } = await import('../dist/lib/chat-session-manager.js');

let originalFetch;
let requests;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? String(init.body) : '' });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function config() {
  return {
    url: 'http://127.0.0.1:0',
    apiKey: 'manager-key',
    account_id: 'account-1',
    silentExitVerifyDelayMs: 0,
    delegation: { enabled: true, maxConcurrent: 10, ttlMinutes: 15, idleMinutes: 999, maxTurnsPerSession: 999 },
  };
}

// Pids far above any live process: the SIGTERM throws ESRCH and is ignored.
function chatSession(pid, roomId, agentId) {
  return {
    sessionKey: `${roomId}|${agentId}`,
    pid,
    roomId,
    agentId,
    cli_type: 'claude',
    adapter: { cliType: 'claude', formatTurn: (s) => String(s), parseStdoutLine: () => ({ stage: null, isResult: false, raw: null }) },
    child: { pid, stdin: { write: () => true, end: () => {} }, once: () => {} },
    configPath: null,
    configPathIsTemp: false,
    pidPath: null,
    turnCount: 1,
    startedAt: Date.now(),
    lastTouchedAt: Date.now(),
    idleTimer: null,
    unrespondedTurnCount: 0,
    unrespondedSince: null,
    unhealthyKilled: false,
    tap: null,
  };
}

test('stopForRoom ends only the session the identity holds in that room', async () => {
  const mgr = new ChatSessionManager(config());
  const superseded = chatSession(4_190_001, 'room-attempt-1', 'rt-shared');
  const orchestrator = chatSession(4_190_002, 'room-mission', 'rt-shared');
  const otherIdentity = chatSession(4_190_003, 'room-attempt-1', 'rt-other');
  for (const s of [superseded, orchestrator, otherIdentity]) mgr._sessions.set(s.sessionKey, s);

  const result = await mgr.stopForRoom('room-attempt-1', 'rt-shared');

  assert.equal(result.count, 1);
  assert.equal(superseded.stopReason, 'superseded');
  assert.equal(orchestrator.stopReason, undefined, 'the same identity in the mission room keeps running');
  assert.equal(otherIdentity.stopReason, undefined);
});

test('a superseded session leaves no failure notice in its old room', async () => {
  const mgr = new ChatSessionManager(config());
  const control = chatSession(4_190_011, 'room-crashed', 'rt-a');
  await mgr._onChildExit(control, 143, 'SIGTERM');
  // The session-status badge is cleared on every exit; the notice is a room message.
  const posted = (roomId) => requests.some((r) => r.method === 'POST' && r.url.endsWith(`/chat-rooms/${roomId}/messages`));
  assert.ok(posted('room-crashed'), 'control: an unexplained exit without a reply does post a notice');

  const superseded = chatSession(4_190_012, 'room-superseded', 'rt-a');
  superseded.stopReason = 'superseded';
  await mgr._onChildExit(superseded, 143, 'SIGTERM');
  assert.ok(!posted('room-superseded'), 'the new attempt already runs in a room of its own');
});

function handlerWith(seen) {
  return new AgentManagerCommandHandler(config(), {
    getInstanceId: () => 'instance-1',
    registry: {
      upsert() {}, markRunning() {}, setWorkingDir() {}, get() { return undefined; },
      markStopped(id) { seen.push(`markStopped:${id}`); },
    },
    contextRegistry: { upsert() {}, delete(id) { seen.push(`context.delete:${id}`); return true; } },
    chatSessionManager: {
      async stopForAgent(id) { seen.push(`chat.stopForAgent:${id}`); return { count: 0, inflight: [] }; },
      async stopForRoom(room, id) { seen.push(`chat.stopForRoom:${room}:${id}`); return { count: 1, inflight: [] }; },
      applyRoomKeepAlive() { return { ok: true }; },
    },
    subagentManager: {
      async stopForAgent(id) { seen.push(`subagent.stopForAgent:${id}`); return { count: 0, inflight: [] }; },
      async stopForRoom(room, id) { seen.push(`subagent.stopForRoom:${room}:${id}`); return { count: 0, inflight: [] }; },
    },
    runtimeSupervisor: {
      async stopForAgent(id) { seen.push(`runtime.stopForAgent:${id}`); return { count: 0, inflight: [] }; },
      async closeRuns(id, runIds) { seen.push(`runtime.closeRuns:${id}:${runIds.join(',')}`); return 1; },
    },
  });
}

test('stop_chat_session stops that room\'s session, one-shots and Hermes runs — nothing else of the identity', async () => {
  const seen = [];
  await handlerWith(seen).handle(JSON.stringify({
    command_id: 'stop-1',
    command: 'stop_chat_session',
    args: { agent_id: 'rt-0123456789abcdef', room_id: 'room-attempt-1', run_ids: ['step-1:1', 'step-1'] },
  }));
  assert.deepEqual(seen, [
    'chat.stopForRoom:room-attempt-1:rt-0123456789abcdef',
    'subagent.stopForRoom:room-attempt-1:rt-0123456789abcdef',
    'runtime.closeRuns:rt-0123456789abcdef:chat:room-attempt-1:rt-0123456789abcdef,step-1:1,step-1',
  ], 'no stopForAgent, no dropped context, no erased secrets');
  const ack = JSON.parse(requests.find((r) => r.url.endsWith('/command/ack')).body);
  assert.equal(ack.status, 'ok');
  assert.match(ack.detail, /chat_sessions=1 subagents=0 runtime_runs=1/);
});

test('stop_chat_session without a room is an error, not a wider stop', async () => {
  const seen = [];
  await handlerWith(seen).handle(JSON.stringify({
    command_id: 'stop-2', command: 'stop_chat_session', args: { agent_id: 'rt-0123456789abcdef' },
  }));
  assert.deepEqual(seen, []);
  const ack = JSON.parse(requests.find((r) => r.url.endsWith('/command/ack')).body);
  assert.equal(ack.status, 'error');
  assert.match(ack.detail, /room_id is required/);
});

test('a report closes once at the persistent turn boundary and sends only a safe failure category', async () => {
  const { reportTurn, reportOutcome } = await import('../dist/lib/report-turn.js');
  const mgr = new ChatSessionManager(config());
  const session = chatSession(4_190_005, 'room-report', 'rt-writer');
  const events = [];
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /room-report\/session-status$/);
    events.push(JSON.parse(init.body));
    return new Response('{"status":"failed"}');
  };
  session.onReportEnd = reportTurn(config(), 'room-report', 'rt-writer', 'one').end;
  mgr._onStdoutParsed(session, { isResult: true, isError: true, raw: { result: "You've hit your weekly limit · resets 12/16 09:00 private" } }, '');
  await session.onReportEnd('completed');
  assert.deepEqual(events, [{ agent_id: 'rt-writer', report_turn: { report_id: 'one', status: 'usage_limit', reset: '12/16 09:00' } }]);
  for (const code of ['-32603', '-32003']) {
    assert.equal(reportOutcome('failed', code + ' usage limit').status, 'usage_limit');
    assert.match(reportOutcome('failed', code).status, /^acp_/);
  }
  assert.equal(reportOutcome('failed', '401 Unauthorized').status, 'auth_failure');
  assert.equal(reportOutcome('failed', 'session_not_found').status, 'missing');
  assert.equal(reportOutcome('failed', 'acp_closed').status, 'interrupted');
  assert.equal(reportOutcome('completed').status, 'completed');
});
