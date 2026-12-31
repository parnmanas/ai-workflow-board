import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { codexAsyncForm } from './codex-async-elicitation.mjs';

const rl = createInterface({ input: process.stdin });
let nextSession = 1;
const lazyRollout = id => join(process.env.CODEX_HOME, 'sessions', 'rollout-2026-12-18T00-00-00-' + id + '.jsonl');
let pendingPrompt = null;
let lastNewSessionParams = null;
let lastPromptParams = null;
// Agent Session 테스트용 — ACP session config options / slash commands / plan / elicitation.
// 다른 테스트(hermes 등)는 이 필드를 무시한다(추가 필드일 뿐).
// 실제 어댑터(codex-acp 1.12 / claude-agent-acp 0.79)는 SDK 1.x 스키마의 `id` 키로 보낸다 — `configId` 가 아니다.
const configOptions = [
  {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fake-fast',
    options: [
      { value: 'fake-fast', name: 'Fake Fast', description: 'cheap' },
      { value: 'fake-smart', name: 'Fake Smart', description: 'better' },
    ],
  },
  { id: 'fast_mode', name: 'Fast mode', category: 'model_config', type: 'boolean', currentValue: false },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'agent', options: [{ value: 'read-only', name: 'Ask for approval' }, { value: 'agent', name: 'Approve for me' }] },
];
// Codex chooses its initial model during thread/start or thread/resume, before
// later ACP config changes. Keep that initial choice visible to the regression.
let loadedModel = null;
if (process.env.FAKE_ACP_CODEX_CONFIG === '1') {
  const config = JSON.parse(process.env.CODEX_CONFIG || '{}');
  configOptions[0].options.push(
    { value: 'gpt-6-astra', name: '6 Astra' },
    { value: 'gpt-6.1-sol', name: '6.1 Sol' },
  );
  configOptions[0].currentValue = config.model || 'gpt-6.1-sol';
  configOptions.push({
    id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select',
    currentValue: config.model_reasoning_effort || 'medium',
    options: [{ value: 'medium', name: 'Medium' }, { value: 'xhigh', name: 'Xhigh' }],
  });
}
let pendingElicitPrompt = null;
let duplicateElicitPrompt = null;
let duplicateElicitParams = null;
let duplicateElicitReplies = [];
let asyncQuestionSessionId = null;
let asyncQuestionRequests = 0;
/** `HOLD_TURN_TEST` 프롬프트 — steering 이나 cancel 이 올 때까지 열어 두는 턴. */
let heldPrompt = null;
// initialize 에서 client 가 광고한 capabilities — 실제 어댑터처럼 slash command 알림은
// 세션 설정(configOptions) 을 이해하는 client 에게만 보낸다(다른 테스트의 이벤트 순서를 건드리지 않게).
let clientCapabilities = {};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function sendAsyncQuestion() {
  send({ jsonrpc: '2.0', id: `async-elicit-${++asyncQuestionRequests}`, method: 'elicitation/create',
    params: { sessionId: asyncQuestionSessionId, ...codexAsyncForm } });
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: asyncQuestionSessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[async-form-sent]' } } } });
}

function invalidParams(id, detail) {
  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32602, message: 'Invalid params', data: detail },
  });
}

// 실제 hermes-agent(acp.schema)는 mcpServers를 http/sse/stdio 판별 유니온으로
// 검증한다. transport 판별자가 빠진 서버 항목은 어떤 variant에도 매칭되지 않아
// session/new가 -32602로 실패한다. fixture가 무조건 성공을 돌려주면 이 계약
// 위반이 테스트를 통과해버리므로(무-transport 사고), 동일하게 검증한다.
function validateMcpServers(servers) {
  if (!Array.isArray(servers)) return 'mcpServers must be an array';
  for (const server of servers) {
    if (!server || typeof server.name !== 'string') {
      return 'mcpServers[].name is required';
    }
    if (server.type === 'http' || server.type === 'sse') {
      if (typeof server.url !== 'string') return `${server.name}: url is required`;
      if (!Array.isArray(server.headers)) return `${server.name}: headers is required`;
      continue;
    }
    if (server.type !== undefined) {
      return `${server.name}: unknown transport ${server.type}`;
    }
    // type이 없으면 stdio variant로만 해석된다.
    if (typeof server.command !== 'string'
      || !Array.isArray(server.args)
      || !Array.isArray(server.env)) {
      return `${server.name}: no matching transport variant`;
    }
  }
  return null;
}

// HermesProcess의 argv/env 구성(프로파일 전달 경로)을 검증하는 테스트를 위한
// opt-in spawn 캡처. 캡처는 아래 argv 검증보다 **먼저** 해야 한다 — exit(2)로
// 죽는 경우에도 테스트가 무엇이 넘어왔는지 볼 수 있어야 한다.
if (process.env.FAKE_ACP_CAPTURE_FILE) {
  writeFileSync(process.env.FAKE_ACP_CAPTURE_FILE, JSON.stringify({
    argv: process.argv.slice(2),
    HERMES_HOME: process.env.HERMES_HOME ?? null,
    HERMES_PROFILE: process.env.HERMES_PROFILE ?? null,
    // Agent Session credential 적용 검증용(agent-session-runner.test.mjs) — 다른 테스트는 읽지 않는다.
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
    // 세션이 띄울 claude 실행 파일(clis/claude/session-executable.ts) — 명령이 정한 env 가 어댑터까지 닿는지.
    CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE ?? null,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
    CLAUDE_CODE_ARTIFACT: process.env.CLAUDE_CODE_ARTIFACT ?? null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
    CODEX_HOME: process.env.CODEX_HOME ?? null,
    CODEX_CONFIG: process.env.CODEX_CONFIG ?? null,
    DISABLE_MCP_CONFIG_FILTERING: process.env.DISABLE_MCP_CONFIG_FILTERING ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    // opencode credential 적용 검증용 — 키는 env 로 주입되고 설정 홈은 XDG 로 고정된다.
    OPENCODE_API_KEY: process.env.OPENCODE_API_KEY ?? null,
    OPENCODE_AUTH_CONTENT: process.env.OPENCODE_AUTH_CONTENT ?? null,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
    HOME: process.env.HOME ?? null,
    AWB_API_KEY: process.env.AWB_API_KEY ?? null,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
    ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL ?? null,
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? null,
    cwd: process.cwd(),
  }));
}

// 실제 `hermes-acp`(acp_adapter/entry.py)의 argparse가 받는 플래그 전량.
// 이 목록 밖의 인자가 오면 argparse는 usage를 찍고 exit(2)로 즉사한다.
// 픽스처가 아무 argv나 조용히 받아주면, 운영에서 100% 죽는 spawn이 테스트에서는
// green으로 통과한다 — 실제로 `--profile claude_opus`가 그렇게 새어나갔다.
const HERMES_ACP_ALLOWED_FLAGS = new Set([
  '-h',
  '--help',
  '--version',
  '--check',
  '--setup',
  '--setup-browser',
  '--yes',
]);

for (const arg of process.argv.slice(2)) {
  if (!HERMES_ACP_ALLOWED_FLAGS.has(arg)) {
    process.stderr.write(
      'usage: hermes-acp [-h] [--version] [--check] [--setup] [--setup-browser]\n'
      + '                  [--yes]\n'
      + `hermes-acp: error: unrecognized arguments: ${process.argv.slice(2).join(' ')}\n`,
    );
    process.exit(2);
  }
}

process.stderr.write('fake ACP ready; Authorization: Bearer super-secret\n');

rl.on('line', (line) => {
  const message = JSON.parse(line);

  if (!Object.hasOwn(message, 'method')) {
    if (String(message.id).startsWith('async-elicit-')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: asyncQuestionSessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[async-form-reply:${message.result?.action}]` } } } });
      return;
    }
    if (String(message.id).startsWith('duplicate-elicit-') && duplicateElicitPrompt) {
      duplicateElicitReplies.push(message.result);
      if (duplicateElicitReplies.length === 2) {
        send({ jsonrpc: '2.0', id: 'duplicate-elicit-3', method: 'elicitation/create', params: duplicateElicitParams });
      } else if (duplicateElicitReplies.length === 3) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: duplicateElicitParams.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(duplicateElicitReplies) } } } });
        result(duplicateElicitPrompt, { stopReason: 'end_turn' });
        duplicateElicitPrompt = null;
      }
      return;
    }
    if (message.id === 'elicit-1' && pendingElicitPrompt) {
      // 질문(폼)에 대한 답 — accept 면 답 내용을 echo 하고 턴을 끝낸다
      const action = message.result?.action;
      if (action === 'accept') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Deploying to ${message.result?.content?.env ?? '?'}` } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'session-1', update: { sessionUpdate: 'plan', entries: [{ content: 'Ask the user', priority: 'high', status: 'completed' }, { content: 'Deploy', priority: 'medium', status: 'in_progress' }] } },
        });
      }
      result(pendingElicitPrompt, { stopReason: action === 'accept' ? 'end_turn' : 'refusal' });
      pendingElicitPrompt = null;
      return;
    }
    if (message.id === 'permission-1' && pendingPrompt) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'usage_update',
            used: 21,
            size: 100,
            usage: { inputTokens: 10, outputTokens: 11, totalTokens: 21 },
          },
        },
      });
      result(pendingPrompt, {
        stopReason: message.result?.outcome?.outcome === 'selected'
          ? 'end_turn'
          : 'refusal',
        usage: { inputTokens: 10, outputTokens: 11, totalTokens: 21 },
      });
      pendingPrompt = null;
    }
    return;
  }

  switch (message.method) {
    case 'initialize': {
      clientCapabilities = message.params?.clientCapabilities ?? {};
      const authUpdate = {
        jsonrpc: '2.0',
        method: '_auth/status_update',
        params: { authStatus: { kind: 'account', label: 'Fake Max', account: { email: 'probe@example.com', organization: 'Fake Org', plan: 'max' } } },
      };
      const initialized = {
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'fake-hermes', version: '0.1.0' },
          // session/options(새 세션의 선택지를 세션 없이) — 지원하는 어댑터만 광고한다(opt-in).
          agentCapabilities: { loadSession: true, ...(process.env.FAKE_ACP_SESSION_OPTIONS === '1' ? { sessionCapabilities: { options: {} } } : {}) },
          authMethods: [],
          ...(process.env.FAKE_ACP_STEERING === '1' ? { _meta: { steering: { supported: true } } } : {}),
        },
      };
      // Force the startup race without relying on scheduler load or a short timer.
      if (process.env.FAKE_ACP_AUTH_TIMING === 'before-initialize') {
        send(authUpdate);
        send(initialized);
      } else if (process.env.FAKE_ACP_AUTH_TIMING === 'with-initialize') {
        process.stdout.write(`${JSON.stringify(initialized)}\n${JSON.stringify(authUpdate)}\n`);
      } else {
        send(initialized);
        setTimeout(() => send(authUpdate), 5);
      }
      break;
    }
    case '_session/steering': {
      const steerText = (message.params?.prompt ?? []).map((b) => b?.text ?? '').join(' ').trim();
      const idleBehavior = message.params?._meta?.steering?.idleBehavior ?? 'none';
      if (!heldPrompt) {
        result(message.id, { outcome: idleBehavior === 'promptRequired' ? 'promptRequired' : 'startedNewTurn' });
        break;
      }
      // 진행 중인 턴이 끼워 넣은 말을 읽고 같은 턴 안에서 답한 뒤 끝난다.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `heard: ${steerText} (${idleBehavior}, ${(message.params?.prompt ?? []).length} block)` },
      } } });
      result(message.id, { outcome: 'injected' });
      result(heldPrompt, { stopReason: 'end_turn' });
      heldPrompt = null;
      break;
    }
    case 'session/new': {
      // codex-acp 는 로그인이 거부되면(만료·이미 쓰인 refresh token) -32000 으로 세션을 열지 않는다.
      if (process.env.FAKE_ACP_AUTH_REQUIRED) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Authentication required' } });
        break;
      }
      loadedModel = configOptions[0].currentValue;
      const invalid = validateMcpServers(message.params?.mcpServers);
      if (invalid) {
        invalidParams(message.id, invalid);
        break;
      }
      lastNewSessionParams = message.params;
      if (process.env.FAKE_ACP_SESSION_CAPTURE_FILE) {
        writeFileSync(
          process.env.FAKE_ACP_SESSION_CAPTURE_FILE,
          JSON.stringify(message.params),
        );
      }
      const sessionId = process.env.FAKE_CODEX_LAZY ? randomUUID() : `session-${nextSession++}`;
      if (process.env.FAKE_ACP_NEW_TITLE) send({
        jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'session_info_update', title: process.env.FAKE_ACP_NEW_TITLE,
        } },
      });
      if (process.env.FAKE_ACP_COMMANDS) send({
        jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'available_commands_update', availableCommands: JSON.parse(process.env.FAKE_ACP_COMMANDS),
        } },
      });
      // codex-acp 는 session/new **응답 전에** MCP 서버 연결을 update 없는 한 번짜리 tool_call 로 알린다
      // (status 가 곧 결과다). 이 시점에는 클라이언트가 아직 세션 id 를 모른다 — 실제 순서를 그대로 재현한다.
      if (clientCapabilities?.session?.configOptions) send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'mcp_startup.awb', title: 'mcp__awb__startup', kind: 'other', status: process.env.FAKE_ACP_MCP_STARTUP_STATUS || 'completed' } },
      });
      result(message.id, { sessionId, configOptions });
      // 어댑터들은 session/new 직후 slash command 목록을 알린다 — 세션 설정을 이해하는 client 에게만
      if (clientCapabilities?.session?.configOptions && !process.env.FAKE_ACP_COMMANDS) send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'review', description: 'Review the working tree', input: { type: 'text', hint: 'optional focus' } },
              { name: 'compact', description: 'Compact the context' },
            ],
          },
        },
      });
      break;
    }
    case 'session/options': {
      // 실제 어댑터(codex-acp 2.14 · claude-agent-acp 0.117)처럼 세션을 만들지 않고 새 세션의 선택지만 답한다.
      if (process.env.FAKE_ACP_AUTH_REQUIRED) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Authentication required' } });
        break;
      }
      if (process.env.FAKE_ACP_OPTIONS_CAPTURE_FILE) {
        appendFileSync(process.env.FAKE_ACP_OPTIONS_CAPTURE_FILE, `${JSON.stringify({
          params: message.params, pid: process.pid,
          CODEX_HOME: process.env.CODEX_HOME ?? null, CODEX_PATH: process.env.CODEX_PATH ?? null,
          AWB_SESSION_ID: process.env.AWB_SESSION_ID ?? null,
          clientCapabilities,
        })}\n`);
      }
      let options = process.env.FAKE_ACP_OPTIONS_MODELS
        ? [{ ...configOptions[0], options: process.env.FAKE_ACP_OPTIONS_MODELS.split(',').map((value) => ({ value, name: value })) }, ...configOptions.slice(1)]
        : configOptions;
      // claude-agent-acp 0.117 · codex-acp 2.14 처럼: AIR 클라이언트(`_meta.jetbrains.air`)에게만 model 선택지마다
      // 그 모델의 effort 단계(`_meta.jetbrains.air.reasoningEfforts`)를 싣는다. 단계가 없는 모델은 meta 가 없다.
      const efforts = process.env.FAKE_ACP_OPTIONS_EFFORTS ? JSON.parse(process.env.FAKE_ACP_OPTIONS_EFFORTS) : null;
      if (efforts && clientCapabilities?._meta?.jetbrains?.air && typeof clientCapabilities._meta.jetbrains.air === 'object') {
        options = options.map((option) => option.category !== 'model' ? option : {
          ...option,
          options: option.options.map((choice) => efforts[choice.value]?.length
            ? { ...choice, _meta: { jetbrains: { air: { version: 1, reasoningEfforts: { values: efforts[choice.value], recommended: efforts[choice.value][0] } } } } }
            : choice),
        });
      }
      result(message.id, { configOptions: options, modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }, { id: 'read-only', name: 'Read only' }] } });
      break;
    }
    case 'session/load': {
      if (process.env.FAKE_CODEX_LAZY && !existsSync(lazyRollout(message.params.sessionId))) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error',
          data: { details: 'no rollout found for thread id ' + message.params.sessionId } } });
        break;
      }
      if (process.env.FAKE_ACP_CLAUDE_REGISTRY) {
        writeFileSync(join(process.env.FAKE_ACP_CLAUDE_REGISTRY, `${process.pid}.json`),
          JSON.stringify({ pid: process.pid, startedAt: Date.now(), sessionId: message.params.sessionId, status: 'busy' }));
      }
      loadedModel = configOptions[0].currentValue;
      const invalid = validateMcpServers(message.params?.mcpServers);
      if (invalid) {
        invalidParams(message.id, invalid);
        break;
      }
      if (process.env.FAKE_ACP_SESSION_CAPTURE_FILE) {
        writeFileSync(process.env.FAKE_ACP_SESSION_CAPTURE_FILE, JSON.stringify(message.params));
      }
      if (process.env.FAKE_ACP_LOAD_TITLE) send({
        jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          session_update: 'session_info_update', title: process.env.FAKE_ACP_LOAD_TITLE,
        } },
      });
      if (process.env.FAKE_ACP_COMMANDS) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_REPLAY_MUST_NOT_APPEAR' },
        } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          session_update: 'available_commands_update', available_commands: JSON.parse(process.env.FAKE_ACP_COMMANDS),
        } } });
      }
      result(message.id, { configOptions });
      break;
    }
    case 'session/set_mode': {
      // 실제 어댑터처럼 빈 결과 + current_mode_update 알림
      result(message.id, {});
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: message.params?.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: message.params?.modeId } },
      });
      break;
    }
    case 'session/set_config_option': {
      const option = configOptions.find((o) => o.id === message.params?.configId);
      if (!option) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `Unknown config option ${message.params?.configId}` } });
        break;
      }
      option.currentValue = message.params.value;
      // Test-controlled ordering, with no sleep: a native form can precede or
      // follow the file watcher. Ending the turn does not wait for an answer.
      if (asyncQuestionSessionId && option.id === 'fast_mode') {
        if (option.currentValue) sendAsyncQuestion();
        else if (heldPrompt) {
          result(heldPrompt, { stopReason: 'end_turn' });
          heldPrompt = null;
        }
      }
      result(message.id, { configOptions });
      break;
    }
    case 'test/last-new-session':
      result(message.id, lastNewSessionParams);
      break;
    case 'test/last-prompt':
      result(message.id, lastPromptParams);
      break;
    case 'session/prompt':
      if (process.env.FAKE_CODEX_LAZY) {
        const id = message.params.sessionId;
        writeFileSync(lazyRollout(id), [
          JSON.stringify({ type: 'session_meta', payload: { id, cwd: process.cwd() } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'first prompt' } }),
        ].join('\n') + '\n');
      }
      if (process.env.FAKE_CODEX_LAZY && JSON.stringify(message.params.prompt).includes('ASYNC_MESSAGE_TEST')) {
        const { sessionId } = message.params;
        const call_id = 'call_notice';
        const messageText = 'The build **passed**.';
        const rows = [];
        for (const [id, text] of [['msg_1', 'Before'], [call_id, messageText], ['msg_2', 'After']]) {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text },
          } } });
          if (id === call_id) {
            rows.push(
              { type: 'response_item', payload: { type: 'function_call', name: 'send_message_to_user_async', call_id,
                arguments: JSON.stringify({ message: text }), status: 'completed' } },
              { type: 'event_msg', payload: { type: 'item_completed', item: {
                type: 'AgentMessage', id, delivery: 'async', phase: 'final_answer', content: [{ type: 'Text', text }],
              } } },
              { type: 'response_item', payload: { type: 'function_call_output', call_id, output: '{"accepted":true}' },
                metadata: { delivered_assistant_message: text } },
            );
          } else rows.push({ type: 'response_item', payload: { type: 'message', id, role: 'assistant',
            content: [{ type: 'output_text', text }] } });
        }
        appendFileSync(lazyRollout(sessionId), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        result(message.id, { stopReason: 'end_turn' });
        break;
      }
      if (process.env.FAKE_CODEX_LAZY && JSON.stringify(message.params.prompt).includes('VIEW_IMAGE_TEST')) {
        const sessionId = message.params.sessionId;
        const path = '/tmp/not-present.png';
        const id = 'call-view';
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
        // codex-acp 2.14 sends a single completed read with no image bytes.
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: id, name: 'view_image', kind: 'read', title: 'View Image ' + path,
          status: 'completed', rawInput: { path }, content: [{ type: 'content', content: { type: 'resource_link', name: path, uri: path } }],
        } } });
        appendFileSync(lazyRollout(sessionId), [
          { type: 'response_item', payload: { type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path }), call_id: id } },
          { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ImageView', id, path } } },
          { type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: [{ type: 'input_image', image_url: image }] } },
        ].map(row => JSON.stringify(row)).join('\n') + '\n');
        result(message.id, { stopReason: 'end_turn' });
        break;
      }
      if (process.env.FAKE_ACP_CLAUDE_REGISTRY) {
        const dir = process.env.FAKE_ACP_CLAUDE_REGISTRY;
        const { sessionId } = JSON.parse(readFileSync(join(dir, `${process.pid}.json`), 'utf8'));
        const text = message.params.prompt.filter(block => block.type === 'text').map(block => block.text).join('\n');
        appendFileSync(join(dir, 'received.jsonl'), JSON.stringify({ sessionId, publicId: message.params.sessionId, text }) + '\n');
      }
      if (JSON.stringify(message.params.prompt).includes('ASYNC_QUESTION_TEST')) {
        heldPrompt = message.id;
        asyncQuestionSessionId = message.params.sessionId;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: asyncQuestionSessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working on it' } } } });
        break;
      }
      if (JSON.stringify(message.params.prompt).includes('RESUME_MODEL_TEST')) {
        const model = configOptions[0].currentValue;
        const recorded = process.env.FAKE_ACP_RECORDED_MODEL;
        const warning = recorded && recorded !== loadedModel
          ? `Warning: recorded with model ${recorded} but resuming with ${loadedModel}. ` : '';
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${warning}Initial model: ${loadedModel}; turn model: ${model}.` },
        } } });
        result(message.id, { stopReason: 'end_turn' });
        break;
      }
      // 업스트림 오류를 조용히 재시도하는 CLI 흉내 — 응답도 알림도 stderr 도 없다
      // (실측: opencode 1.18.32 의 무료 모델 429). 러너의 침묵 감시가 이 상황을 본다.
      if (process.env.FAKE_ACP_SILENT_PROMPT === '1') break;
      if (process.env.FAKE_ACP_PROMPT_TITLE) send({
        jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          sessionUpdate: 'session_info_update', title: process.env.FAKE_ACP_PROMPT_TITLE,
        } },
      });
      if (JSON.stringify(message.params.prompt).includes('TICK_TURN_TEST')) {
        // 오래 걸리지만 계속 일하는 턴 — 일정 간격으로 출력하다 끝난다(멎은 턴과 구분되어야 한다).
        const ticks = Number(process.env.FAKE_ACP_TICKS) || 10;
        const everyMs = Number(process.env.FAKE_ACP_TICK_MS) || 100;
        let n = 0;
        const timer = setInterval(() => {
          n += 1;
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `step ${n} ` },
          } } });
          if (n >= ticks) {
            clearInterval(timer);
            result(message.id, { stopReason: 'end_turn' });
          }
        }, everyMs);
        break;
      }
      if (JSON.stringify(message.params.prompt).includes('HOLD_TURN_TEST')) {
        // 일하는 중인 턴 — steering 이나 cancel 이 올 때까지 열어 둔다.
        heldPrompt = message.id;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working on it' },
        } } });
        break;
      }
      if (process.env.FAKE_ACP_FAST_PROMPT === '1') {
        result(message.id, { stopReason: 'end_turn' });
        break;
      }
      if (process.env.FAKE_ACP_COMMANDS && message.params.prompt?.[0]?.text?.startsWith('/')) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Native command: ${message.params.prompt[0].text}` },
        } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
          sessionUpdate: 'available_commands_update', availableCommands: [],
        } } });
        result(message.id, { stopReason: 'end_turn' });
        break;
      }
      if (JSON.stringify(message.params.prompt).includes('PROVIDER_ERROR_TEST')) {
        send({ jsonrpc: '2.0', id: message.id, error: {
          code: -32603,
          message: 'Internal error: The request contains invalid parameters.',
          data: { service: 'session', errorName: 'APIError' },
        } });
        break;
      }
      if (JSON.stringify(message.params.prompt).includes('OVERSIZED_TEST')) {
        // 거대한 tool 출력이 알림 한 줄로 오는 상황 — 그 줄 뒤의 스트림이 멀쩡해야 한다.
        process.stdout.write(`${'x'.repeat(8192)}\n`);
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still here' } } },
        });
        result(message.id, { stopReason: 'end_turn' });
        break;
      }
      if (JSON.stringify(message.params.prompt).includes('ELICIT_DUPLICATE')) {
        duplicateElicitPrompt = message.id;
        duplicateElicitReplies = [];
        duplicateElicitParams = { sessionId: message.params.sessionId, mode: 'form', toolCallId: 'question-tool',
          message: 'Which environment?', requestedSchema: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'] } };
        for (const id of ['duplicate-elicit-1', 'duplicate-elicit-2']) {
          send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: duplicateElicitParams });
        }
        break;
      }
      if (JSON.stringify(message.params.prompt).includes('ELICIT_TEST')) {
        // plan 을 알린 뒤 폼 질문을 던지고, 답이 올 때까지 턴을 연다 (Agent Session elicitation 테스트)
        pendingElicitPrompt = message.id;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'plan', entries: [{ content: 'Ask the user', priority: 'high', status: 'in_progress' }, { content: 'Deploy', priority: 'medium', status: 'pending' }] } },
        });
        send({
          jsonrpc: '2.0',
          id: 'elicit-1',
          method: 'elicitation/create',
          params: {
            sessionId: message.params.sessionId,
            mode: 'form',
            message: 'Which environment should I deploy to?',
            requestedSchema: {
              type: 'object',
              title: 'Deployment target',
              properties: {
                env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] },
                notes: { type: 'string', title: 'Notes', maxLength: 200 },
              },
              required: ['env'],
            },
          },
        });
        break;
      }
      pendingPrompt = message.id;
      // 프롬프트 이미지 블록 테스트가 어댑터가 받은 모양을 단언한다.
      lastPromptParams = message.params;
      if (process.env.FAKE_ACP_PROMPT_CAPTURE_FILE) {
        writeFileSync(process.env.FAKE_ACP_PROMPT_CAPTURE_FILE, JSON.stringify(message.params));
      }
      if (JSON.stringify(message.params.prompt).includes('CHILD_EVENT_TEST')) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: message.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'child-1',
              title: 'Delegate research subagent',
              kind: 'delegate',
              status: 'in_progress',
              rawInput: {
                depth: 1,
                tools: ['read'],
                skills: ['review'],
              },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: message.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'child-1',
              status: 'completed',
              rawOutput: { summary: 'research complete' },
            },
          },
        });
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'thinking' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hello' },
          },
        },
      });
      // 이미지 블록 — 실제 claude-agent-acp 가 보내는 모양 그대로(base64 + mimeType).
      // 예전에는 클라이언트가 `.text` 만 읽어 이것이 조용히 사라졌다.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            // 1x1 PNG
            content: {
              type: 'image',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
              mimeType: 'image/png',
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: 'Read file',
            kind: 'read',
            status: 'in_progress',
            rawInput: { path: 'README.md' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            status: 'completed',
            // claude-agent-acp 가 PNG 를 Read 한 결과를 보내는 모양 그대로: rawOutput 은 SDK 원본
            // (base64 포함), content[] 는 ACP 로 변환된 블록(이미지 + 모델용 주석 텍스트).
            rawOutput: [
              { type: 'text', text: 'done' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==' } },
            ],
            content: [
              { type: 'content', content: { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', mimeType: 'image/png' } },
              { type: 'content', content: { type: 'text', text: '[Image: original 1x1, displayed at 1x1.]' } },
            ],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: 'permission-1',
        method: 'session/request_permission',
        params: {
          sessionId: message.params.sessionId,
          toolCall: { toolCallId: 'tool-2', title: 'Run command', kind: 'execute' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      break;
    case 'session/cancel':
      if (heldPrompt) {
        const held = heldPrompt;
        heldPrompt = null;
        const delayMs = Number(process.env.FAKE_ACP_CANCEL_DELAY_MS) || 0;
        // 멈추는 데 시간이 걸리는 에이전트 — 하던 말을 마치고 나서 프롬프트에 답한다.
        if (delayMs) setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' — stopped cleanly' },
          } } });
          result(held, { stopReason: 'cancelled' });
        }, delayMs);
        else result(held, { stopReason: 'cancelled' });
      }
      send({
        jsonrpc: '2.0',
        method: 'test/cancelled',
        params: { sessionId: message.params.sessionId },
      });
      if (Object.hasOwn(message, 'id')) result(message.id, null);
      break;
    case 'session/close':
      if (process.env.FAKE_ACP_NO_CLOSE === '1') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'Unknown method: session/close' },
        });
      } else {
        result(message.id, {});
      }
      break;
    case 'test/oversized': {
      // 한도를 넘는 줄 하나를 뱉고, 곧바로 정상 알림과 응답을 잇는다. 줄을 건너뛰고
      // 재동기화하는 클라이언트라면 뒤의 둘이 멀쩡히 도착해야 한다.
      const bytes = Number(message.params?.bytes) || 8192;
      process.stdout.write(`${'x'.repeat(bytes)}\n`);
      send({ jsonrpc: '2.0', method: 'test/after-oversized', params: { ok: true } });
      result(message.id, { survived: true });
      break;
    }
    case 'test/hang':
      break;
    case 'test/malformed':
      process.stdout.write('not-json\n');
      break;
    case 'test/exit':
      process.exit(17);
      break;
    default:
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Unknown method: ${message.method}` },
      });
  }
});
