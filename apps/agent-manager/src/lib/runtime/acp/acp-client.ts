import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import crossSpawn from 'cross-spawn';

import type { RuntimeEvent, RuntimeImage } from '../runtime-events.js';
import type {
  AcpAuthStatus,
  AcpElicitationOutcome,
  AcpElicitationRequest,
  AcpInitializeRequest,
  AcpInitializeResponse,
  AcpLoadSessionRequest,
  AcpMcpServer,
  AcpNewSessionRequest,
  AcpNewSessionResponse,
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpPromptRequest,
  AcpPromptResponse,
  AcpSessionUpdateParams,
  AcpSetConfigOptionRequest,
  AcpSteerRequest,
  AcpSteerResponse,
  AcpUsage,
} from './acp-types.js';
import { ACP_AUTH_STATUS_METHOD, ACP_PROTOCOL_VERSION, ACP_STEERING_METHOD } from './acp-types.js';
import {
  AcpProtocolError,
  JsonRpcPeer,
  type JsonRpcPeerOptions,
  type JsonRpcRequestOptions,
} from './json-rpc-peer.js';
import { isChildTool } from '../collaboration-governor.js';

export { AcpProtocolError } from './json-rpc-peer.js';

export interface AcpClientSpawnOptions extends JsonRpcPeerOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  spawnOptions?: Omit<SpawnOptionsWithoutStdio, 'cwd' | 'env' | 'shell'>;
  onEvent?: (event: RuntimeEvent) => void;
  /** `withdrawn` 은 어댑터가 이 요청을 거두면(`$/cancel_request`) 중단된다 — 그래도 답은 한다. */
  onPermissionRequest?: (
    request: AcpPermissionRequest,
    withdrawn: AbortSignal,
  ) => AcpPermissionOutcome | Promise<AcpPermissionOutcome>;
  /** `elicitation/create` — 없으면 `cancel` 로 답한다(어댑터는 client capability 를 보고만 보낸다). */
  onElicitation?: (
    request: AcpElicitationRequest,
    withdrawn: AbortSignal,
  ) => AcpElicitationOutcome | Promise<AcpElicitationOutcome>;
  /** `_auth/status_update` — 어댑터가 자기 로그인 신원을 알려 줄 때. 모르면 아예 오지 않는다. */
  onAuthStatus?: (status: AcpAuthStatus) => void;
}

/** 세션 상태 업데이트 중 정규화하지 않고 원문을 그대로 넘기는 종류 — 러너가 config option / slash command / plan / 제목을 읽는다. */
const RAW_SESSION_UPDATE_KINDS = new Set([
  'available_commands_update',
  'config_option_update',
  'current_mode_update',
  'plan',
  'plan_update',
  'plan_removed',
  'session_info_update',
]);

/** diagnostic 용 sanitize 는 4단계에서 자르는데 config option 의 선택지(옵션 배열 안의 객체)는 5단계라 통째로 사라진다. 이 종류는 넉넉히 보존한다. */
function boundRawUpdate(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return value.slice(0, 8_192);
  if (Array.isArray(value)) return value.slice(0, 300).map((entry) => boundRawUpdate(entry, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 100)) result[key] = boundRawUpdate(entry, depth + 1);
  return result;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function field(value: Record<string, unknown>, camel: string, snake: string): unknown {
  return value[camel] ?? value[snake];
}

function sanitizeDiagnostic(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') return value.slice(0, 2_048);
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => sanitizeDiagnostic(entry, depth + 1));
  }
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 50)) {
    result[key] = /token|secret|password|authorization|api.?key/i.test(key)
      ? '[REDACTED]'
      : sanitizeDiagnostic(entry, depth + 1);
  }
  return result;
}

function normalizeUsage(sessionId: string, usageValue: unknown): RuntimeEvent {
  const usage = objectValue(usageValue);
  return {
    type: 'usage',
    sessionId,
    inputTokens: numberValue(field(usage, 'inputTokens', 'input_tokens')),
    outputTokens: numberValue(field(usage, 'outputTokens', 'output_tokens')),
    totalTokens: numberValue(field(usage, 'totalTokens', 'total_tokens')),
    cachedReadTokens: numberValue(field(usage, 'cachedReadTokens', 'cached_read_tokens')),
    thoughtTokens: numberValue(field(usage, 'thoughtTokens', 'thought_tokens')),
  };
}

/**
 * tool 결과(`tool_call_update.content[]`)의 이미지들. 어댑터(claude-agent-acp)는 Read 한 PNG 같은
 * tool 결과 이미지를 `{type:'content', content:{type:'image', data, mimeType}}` 로 싣는다.
 * 예전에는 이 배열을 읽지 않고 `rawOutput` 만 써서, 이미지는 사라지고 옆에 붙은 모델용 주석
 * (`[Image: original 3437x674, displayed at 2000x392 …]`)만 화면에 남았다.
 */
function imagesFromToolContent(content: unknown): RuntimeImage[] {
  if (!Array.isArray(content)) return [];
  const out: RuntimeImage[] = [];
  for (const item of content) {
    const wrapper = objectValue(item);
    const block = stringValue(wrapper.type) === 'content' ? objectValue(wrapper.content) : wrapper;
    if (stringValue(block.type) !== 'image') continue;
    const data = stringValue(block.data);
    const uri = stringValue(block.uri);
    if (!data && !uri) continue;
    out.push({ mimeType: stringValue(field(block, 'mimeType', 'mime_type')), data, uri });
  }
  return out;
}

/**
 * 원시 tool 출력에서 이미지 base64 를 걷어낸다. 이미지는 따로 흐르므로 출력에는 "이미지가
 * 있었다" 는 표식만 남긴다. 모양은 SDK(`{type:'image', source:{type:'base64', data}}`)와
 * ACP(`{type:'image', data}`) 둘 다 받는다. 그 외 값은 그대로 둔다.
 */
export function stripImageData(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stripImageData(v, depth + 1));
  const obj = value as Record<string, unknown>;
  if (obj.type === 'image') {
    const source = objectValue(obj.source);
    const mime = stringValue(field(obj, 'mimeType', 'mime_type')) || stringValue(source.media_type);
    return { type: 'image', ...(mime ? { mime_type: mime } : {}), note: 'image shown in the transcript' };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = stripImageData(v, depth + 1);
  return out;
}

function normalizeUpdate(
  paramsValue: unknown,
  childToolCalls: Set<string>,
): RuntimeEvent {
  const params = objectValue(paramsValue) as unknown as AcpSessionUpdateParams;
  const sessionId = stringValue(
    (params as unknown as Record<string, unknown>).sessionId
      ?? (params as unknown as Record<string, unknown>).session_id,
  );
  const update = objectValue(params.update);
  const kind = stringValue(field(update, 'sessionUpdate', 'session_update'));

  if (kind === 'agent_message_chunk' || kind === 'user_message_chunk') {
    const content = objectValue(update.content);
    // 이미지 블록은 `.text` 가 없다 — 예전에는 그래서 빈 문자열이 되어 **조용히 사라졌다**.
    // 어댑터(claude-agent-acp)는 실제로 `{type:'image', data:<base64>, mimeType}` 를
    // 이 업데이트에 실어 보낸다(tool 결과 이미지도 같은 모양으로 변환된다).
    if (stringValue(content.type) === 'image') {
      return {
        type: 'image_block',
        sessionId,
        mimeType: stringValue(field(content, 'mimeType', 'mime_type')),
        data: stringValue(content.data),
        uri: stringValue(content.uri),
      };
    }
    const messageId = kind === 'agent_message_chunk' && stringValue(field(update, 'messageId', 'message_id'));
    return { type: 'message_delta', sessionId, text: stringValue(content.text), ...(messageId ? { messageId } : {}) };
  }
  if (kind === 'agent_thought_chunk') {
    const content = objectValue(update.content);
    return { type: 'reasoning_delta', sessionId, text: stringValue(content.text) };
  }
  if (kind === 'tool_call') {
    const toolCallId = stringValue(field(update, 'toolCallId', 'tool_call_id'));
    const title = stringValue(update.title);
    const toolKind = stringValue(update.kind) || undefined;
    if (isChildTool({ title, kind: toolKind })) {
      childToolCalls.add(toolCallId);
      return {
        type: 'child_started',
        sessionId,
        childRunId: toolCallId,
        title,
        kind: toolKind,
        input: field(update, 'rawInput', 'raw_input'),
      };
    }
    return {
      type: 'tool_started',
      sessionId,
      toolCallId,
      title,
      kind: toolKind,
      input: field(update, 'rawInput', 'raw_input'),
      ...(stringValue(update.status) ? { status: stringValue(update.status) } : {}),
    };
  }
  if (kind === 'tool_call_update') {
    const status = stringValue(update.status);
    const toolCallId = stringValue(field(update, 'toolCallId', 'tool_call_id'));
    if (
      childToolCalls.has(toolCallId)
      && (status === 'completed' || status === 'failed' || status === 'cancelled')
    ) {
      childToolCalls.delete(toolCallId);
      return {
        type: 'child_finished',
        sessionId,
        childRunId: toolCallId,
        status: status as 'completed' | 'failed' | 'cancelled',
        output: field(update, 'rawOutput', 'raw_output'),
      };
    }
    const images = imagesFromToolContent(update.content);
    return {
      type: status === 'completed' || status === 'failed'
        ? 'tool_completed'
        : 'tool_updated',
      sessionId,
      toolCallId,
      status: status || undefined,
      // base64 는 걷어낸다 — 이미지는 `images` 로 따로 흐르고, 그대로 두면 payload 상한에 걸려
      // 출력 전체가 `{truncated}` 로 바뀐다.
      output: stripImageData(field(update, 'rawOutput', 'raw_output')),
      ...(images.length ? { images } : {}),
    };
  }
  if (kind === 'usage_update') {
    const nativeUsage = update.usage ?? {
      inputTokens: update.inputTokens,
      outputTokens: update.outputTokens,
      totalTokens: update.used,
    };
    return normalizeUsage(sessionId, nativeUsage);
  }
  return {
    type: 'diagnostic',
    method: 'session/update',
    sessionId,
    data: RAW_SESSION_UPDATE_KINDS.has(kind) ? boundRawUpdate(update) : sanitizeDiagnostic(update),
  };
}

/**
 * Opening takes longer when the account added an MCP server that is a command (lib/account-mcp-servers.ts): a package
 * runner may download it first, and Hermes waits up to 60 s for it. `host` is AWB's own command.
 */
function openLimit({ mcpServers }: { mcpServers?: AcpMcpServer[] }): JsonRpcRequestOptions | undefined {
  return mcpServers?.some((server) => 'command' in server && server.name !== 'host') ? { timeoutMs: 90_000 } : undefined;
}

export class AcpClient {
  readonly #peer: JsonRpcPeer;
  readonly #onEvent?: (event: RuntimeEvent) => void;
  readonly #onPermissionRequest?: AcpClientSpawnOptions['onPermissionRequest'];
  readonly #onElicitation?: AcpClientSpawnOptions['onElicitation'];
  readonly #onAuthStatus?: AcpClientSpawnOptions['onAuthStatus'];
  readonly #childToolCalls = new Set<string>();

  private constructor(
    peer: JsonRpcPeer,
    options: Pick<AcpClientSpawnOptions, 'onEvent' | 'onPermissionRequest' | 'onElicitation' | 'onAuthStatus'>,
  ) {
    this.#peer = peer;
    this.#onEvent = options.onEvent;
    this.#onPermissionRequest = options.onPermissionRequest;
    this.#onElicitation = options.onElicitation;
    this.#onAuthStatus = options.onAuthStatus;
  }

  static async spawn(options: AcpClientSpawnOptions): Promise<AcpClient> {
    if (!options.command.trim()) {
      throw new AcpProtocolError('acp_write_failed', 'ACP command is required');
    }
    let client: AcpClient | undefined;
    // cross-spawn: Windows 에서 어댑터가 npm 배치 shim(`codex-acp.cmd`, `claude-agent-acp.cmd`)
    // 이거나 `npx` 폴백일 때 node 의 spawn() 은 `.cmd` 를 직접 실행하지 못한다(bare `npx` 는
    // ENOENT, `.cmd` 절대경로는 EINVAL). cross-spawn 은 PATHEXT 로 shim 을 찾아
    // `cmd.exe /d /s /c` 로 감싸고 인자를 escape 한다 — cli-resolver 가 다른 CLI 에 쓰는 것과
    // 같은 경로. POSIX 에서는 child_process.spawn 과 동일하다.
    const child = crossSpawn(options.command, options.args ?? [], {
      ...options.spawnOptions,
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    const peer = new JsonRpcPeer(child, {
      requestTimeoutMs: options.requestTimeoutMs,
      maxLineBytes: options.maxLineBytes,
      maxMessageBytes: options.maxMessageBytes,
      skipOversizedLines: options.skipOversizedLines,
      onOversizedLine: options.onOversizedLine,
      onStderr: options.onStderr,
      onNotification: (method, params) => {
        if (client) client.#handleNotification(method, params);
      },
      onRequest: (method, params, signal) => {
        if (!client) throw new Error('ACP client is not ready');
        return client.#handleRequest(method, params, signal);
      },
    });
    client = new AcpClient(peer, options);
    return client;
  }

  get process() {
    return this.#peer.process;
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: JsonRpcRequestOptions,
  ): Promise<T> {
    return this.#peer.request<T>(method, params, options);
  }

  initialize(request: AcpInitializeRequest): Promise<AcpInitializeResponse> {
    return this.request('initialize', {
      protocolVersion: request.protocolVersion ?? ACP_PROTOCOL_VERSION,
      clientCapabilities: request.clientCapabilities ?? {},
      clientInfo: request.clientInfo,
    });
  }

  newSession(request: AcpNewSessionRequest): Promise<AcpNewSessionResponse> {
    return this.request('session/new', request, openLimit(request));
  }

  loadSession(request: AcpLoadSessionRequest): Promise<Record<string, unknown>> {
    return this.request('session/load', request, openLimit(request));
  }

  prompt(
    request: AcpPromptRequest,
    options?: JsonRpcRequestOptions,
  ): Promise<AcpPromptResponse> {
    return this.request('session/prompt', request, options);
  }

  /** `_session/steering` — 진행 중인 턴에 끼워 넣는다. 어댑터가 광고할 때만 부를 것. */
  steer(request: AcpSteerRequest, options?: JsonRpcRequestOptions): Promise<AcpSteerResponse> {
    return this.request(ACP_STEERING_METHOD, request, options);
  }

  async cancel(sessionId: string): Promise<void> {
    this.#peer.notify('session/cancel', { sessionId });
  }

  /** ACP `session/set_config_option` — 응답의 `configOptions` 가 전체 목록이다. */
  setConfigOption(request: AcpSetConfigOptionRequest, options?: JsonRpcRequestOptions): Promise<{ configOptions?: unknown }> {
    return this.request('session/set_config_option', request, options);
  }

  /** ACP `authenticate` — 어댑터가 `session/new` 를 auth required 로 거부할 때 부른다. */
  authenticate(methodId: string, options?: JsonRpcRequestOptions): Promise<unknown> {
    return this.request('authenticate', { methodId }, options);
  }

  async closeSession(sessionId: string, options?: JsonRpcRequestOptions): Promise<void> {
    await this.request('session/close', { sessionId }, options);
  }

  close(): void {
    this.#peer.close();
  }

  #handleNotification(method: string, params: unknown): void {
    if (method === 'session/update') {
      this.#onEvent?.(normalizeUpdate(params, this.#childToolCalls));
      return;
    }
    if (method === ACP_AUTH_STATUS_METHOD) {
      const status = objectValue(params).authStatus;
      if (status && typeof status === 'object') this.#onAuthStatus?.(status as AcpAuthStatus);
      return;
    }
    const data = objectValue(params);
    this.#onEvent?.({
      type: 'diagnostic',
      method,
      sessionId: stringValue(data.sessionId ?? data.session_id) || undefined,
      data: sanitizeDiagnostic(params),
    });
  }

  async #handleRequest(method: string, params: unknown, withdrawn: AbortSignal): Promise<unknown> {
    if (method === 'session/request_permission') {
      const request = params as AcpPermissionRequest;
      const outcome = this.#onPermissionRequest
        ? await this.#onPermissionRequest(request, withdrawn)
        : { outcome: 'cancelled' as const };
      return { outcome };
    }
    if (method === 'elicitation/create' || method === 'elicitation/request') {
      const request = params as AcpElicitationRequest;
      return this.#onElicitation ? await this.#onElicitation(request, withdrawn) : { action: 'cancel' as const };
    }
    throw new Error(`Unsupported ACP client request: ${method}`);
  }
}

export function runtimeEventFromPromptUsage(
  sessionId: string,
  usage?: AcpUsage,
): RuntimeEvent | null {
  return usage ? normalizeUsage(sessionId, usage) : null;
}
