import { mergeSessionConfig } from '../../common/session-launch-options';
import { isAcceptedOutput, restoreCodexNotices } from './codex-session-history';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { In, IsNull, Like, Repository, DataSource } from 'typeorm';
import { ApiKey } from '../../entities/ApiKey';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { AgentSessionCliSetting } from '../../entities/AgentSessionCliSetting';
import { AgentSessionExecution } from '../../entities/AgentSessionExecution';
import { ClaudeBackendProfile } from '../../entities/ClaudeBackendProfile';
import { Credential } from '../../entities/Credential';
import { flushSqljs } from '../../db';
import { profileEntityToRuntime } from '../../common/claude-backend-registry';
import { CLI_CATALOG, cliDescriptor } from '../../common/cli-catalog';
import { MANAGER_CAPABILITY_ACCOUNT_MCP } from '../../common/manager-capability-gate';
import type { CliRuntimeProfile } from '../../common/cli-runtime-profiles';
import { decrypt } from '../../services/encryption.service';
import { normalizeCredentialFields } from '../../common/credential-fields';
import { activityEvents } from '../../services/activity.service';
import { AgentConnectivityRegistry } from '../../services/agent-connectivity.registry';
import { LogService } from '../../services/log.service';
import { InstanceRecord, InstanceRegistryService, type AgentSessionHeartbeatEntry } from '../agent-manager/instance-registry.service';
import { type CatalogAdapter, type CatalogProbeRequest, HostModelsService, type KnownConfigMeta, modelLabelsFromOptions, parseKnownConfigMeta } from '../agent-manager/host-models.service';
import { cleanEffortLevels, effortOptionFor } from '../agent-manager/host-effort-options';
import {
  ACP_SESSION_CLIS,
  AGENT_SESSION_COMMANDS_MAX,
  AGENT_SESSION_CONFIG_OPTIONS_MAX,
  AGENT_SESSION_CONFIG_OPTION_VALUES_MAX,
  AGENT_SESSION_EVENT_BATCH_MAX,
  AGENT_SESSION_EVENT_PAYLOAD_MAX_CHARS,
  AGENT_SESSION_EVENT_TYPES,
  AGENT_SESSION_MODE_DEFAULT_KEY,
  AGENT_SESSION_PROMPT_MAX_CHARS,
  AGENT_SESSION_PROMPT_MAX_IMAGES,
  AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES,
  AGENT_SESSION_IMAGE_CHUNK_BYTES,
  AGENT_SESSION_RECORD_SETTING_KEYS,
  AGENT_SESSION_STATUSES,
  agentSessionAcceptsPrompt,
  HOST_CHECK_TURN_PREFIX,
  type AgentSessionAuth,
  type AgentSessionCommand,
  type AgentSessionConfigOption,
  type AgentSessionEventRecord,
  type AgentSessionRecordSettings,
  type AgentSessionSummary,
} from '../../common/types/agent-sessions';
import type {
  AgentSessionLiveSnapshot,
  AgentSessionModeOption,
  AgentSessionRequestPayload,
} from '../../common/types/stream-events';
import { HOST_RPC_FAILED_STATUS, HOST_RPC_TIMEOUT_STATUS } from '../../common/host-rpc-status';
import { operatorInstructionsForSession, type OperatorInstructions } from '../voice/operator-instructions';

/** 컨트롤러가 HTTP 상태로 옮기는 도메인 오류. */
export class AgentSessionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message || code);
    this.name = 'AgentSessionError';
  }
}

/** Server-only provenance; never accepted from the REST prompt body. */
export interface SessionPromptOptions {
  duringTurn?: boolean;
  userPrompt?: boolean;
  hostCheck?: boolean;
  /** 프로세스를 새로 띄워야 하는데 계정의 로그인을 받지 못하면 실패로 끝낸다. 지켜보는 사람이 없는 실행이 준다. */
  requireLogins?: boolean;
  messageChainDepth?: number;
  /** 호출자가 미리 정한 턴 id — 넘기기 전에 그 id 를 저장해 두려는 쪽(작업 제안의 배달)이 준다. */
  turnId?: string;
  /** 요청이 나가기 바로 전에 부른다(그 사이에 기다림이 없다). 여기서 던지면 아무것도 보내지 않는다. */
  beforeDispatch?: (turnId: string) => void;
}

/** CLI 설정에 묶인 credential 의 공개 투영(비밀 없음). */
export interface AgentSessionCredentialRef {
  id: string;
  name: string;
  provider: string;
  scope: 'global' | 'account';
}

/** 사람 없이 도는 세션을 열 수 없는 까닭 — 묻지 않고 일하는 모드가 없는 CLI · 그 호스트에서 열 수 없는 CLI · 권한 모드를 고를 수 없는 예전 매니저. */
export type UnattendedProblem = 'cli_not_unattended' | 'cli_not_on_host' | 'manager_too_old';

/** 세션을 열 수 있는 Runtime Host 한 대 (+ 그 장비에서 세션이 되는 CLI). */
export interface AgentSessionHost {
  manager_id: string;
  instance_id: string;
  hostname: string;
  /** Agent.name (운영자가 붙인 이름) — 없으면 hostname. */
  name: string;
  clis: string[];
  plugin_version: string;
  last_seen_at: string;
  /** cli → 이 계정의 CLI 설정(credential). null = 장비 운영자 로그인 사용. */
  cli_settings: Record<string, AgentSessionCredentialRef | null>;
}

export interface AgentSessionCliSettings {
  manager_id: string;
  cli: string;
  /** 이 CLI 가 AWB credential 을 받을 수 있는가(hermes 는 아직 아니다). */
  supports_credential: boolean;
  /** Keep an unavailable binding visible so the user can explicitly replace it. */
  credential_id: string | null;
  credential: AgentSessionCredentialRef | null;
  candidates: AgentSessionCredentialRef[];
  /** 이 CLI 가 backend profile 을 받을 수 있는가(Claude backend profile 이라 claude 뿐). */
  supports_backend: boolean;
  /** 고른 backend — null 이면 CLI 기본 엔드포인트. */
  backend: AgentSessionBackendRef | null;
  /** 인스턴스 전역 backend profile 목록. */
  backend_candidates: AgentSessionBackendRef[];
  /** 세션을 열 때마다 다시 걸 설정 — `{ [configId]: value }`, `__mode` 는 레거시 set_mode. */
  default_config: Record<string, string | boolean>;
  /** 마지막으로 본 선택지 — 세션이 열리기 전(새 세션 모달)에 고를 수 있게 한다. */
  known_config_options: AgentSessionConfigOption[];
  launch_options: AgentSessionConfigOption[];
  updated_at: string | null;
}

/** backend profile 을 받을 수 있는 CLI — cli-catalog.ts `sessions.backend_profile` (Claude backend profile 이므로 claude 뿐). */
export const BACKEND_PROFILE_CLIS: ReadonlySet<string> = new Set(
  CLI_CATALOG.filter((d) => d.sessions.backend_profile).map((d) => d.id),
);

/** 화면에 보여 줄 backend profile 투영(비밀 없음). */
export interface AgentSessionBackendRef {
  id: string;
  name: string;
  protocol: string;
  model: string;
  base_url: string;
}

/** CLI → 호환 credential provider 접두어. agents 화면의 CLI_TO_CREDENTIAL_PREFIX 와 같은 규약.
 *  cli-catalog.ts 에서 파생: 세션을 열 수 있고(`sessions.acp`) credential 개념이 있는 CLI 만. */
export const SESSION_CLI_CREDENTIAL_PREFIX: Record<string, string> = Object.fromEntries(
  CLI_CATALOG
    .filter((d) => d.sessions.acp && d.credential)
    .map((d) => [d.id, d.credential!.prefix]),
);

export interface ManagerStatePatch {
  /** Process identity + monotonic state order, shared by events, heartbeat and RPC reads. */
  state_id?: string;
  state_seq?: number;
  turn_id?: string;
  status?: string;
  cwd?: string;
  title?: string;
  current_mode?: string | null;
  available_modes?: AgentSessionModeOption[] | null;
  config_options?: AgentSessionConfigOption[] | null;
  available_commands?: AgentSessionCommand[] | null;
  auth?: AgentSessionAuth | null;
  logins_missing?: string | null;
  resume_supported?: boolean;
  last_error?: string | null;
  /** last_error 의 기계용 코드(`resume_locked_external` 등). 화면이 그 코드로 할 수 있는 일
   *  (강제로 열기)을 정한다 — 문구만 저장하면 페이지를 새로 연 뒤엔 무엇을 할 수 있는지 잃는다. */
  last_error_code?: string | null;
  reason?: string;
}

interface LiveState {
  /** Internal observation order; wall-clock milliseconds can tie or move backwards. */
  revision: number;
  manager_id: string;
  manager_name: string;
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  status: string;
  current_mode: string | null;
  available_modes: AgentSessionModeOption[];
  config_options: AgentSessionConfigOption[];
  available_commands: AgentSessionCommand[];
  auth: AgentSessionAuth | null;
  logins_missing: string | null;
  resume_supported: boolean;
  last_error: string | null;
  last_error_code: string | null;
  driver_user_id: string | null;
  messageChainDepth?: number;
  currentTurnId?: string;
  pendingTurnId?: string;
  pendingTurnSince?: number;
  managerStateId?: string;
  managerStateSeq?: number;
  retiredManagerStates?: Set<string>;
  updated_at: number;
}

/**
 * 사용자의 답을 기다리는 요청(권한·질문) 하나 — 매니저가 중계한 `permission_request` / `elicitation_request`(form)
 * 에서 만들고, 결정 행·턴 종료·프로세스 종료에서 지운다. 메모리에만 둔다(서버가 다시 뜨면 화면의 기록 RPC 가
 * 카드를 되살린다). operator 가 말로 받은 답을 전할 때 무엇이 미결인지 여기서 본다(docs/voice-operator.md "말로 답하기").
 */
export interface PendingSessionInteraction {
  kind: 'permission' | 'question';
  /** permission 이면 request_id, question 이면 elicitation_id. */
  id: string;
  turn_id: string;
  /** 권한 요청의 제목 · 질문 문장. */
  title: string;
  description: string;
  /** 권한 요청의 선택지. */
  options: Array<{ option_id: string; name: string; kind: string }>;
  /** 질문(form)의 JSON Schema. */
  schema: Record<string, unknown> | null;
  /** Nonblocking native question; survives the turn that presented it. */
  async?: boolean;
  created_at: string;
}

interface PendingRpc {
  manager_id: string;
  account_id: string;
  /** A new session has no execution binding until the adapter returns its ID. */
  openingCredential?: string;
  op: string;
  created_at: number;
  resolve: (body: RpcResponseBody) => void;
  timer: NodeJS.Timeout;
  /** 매니저 스트림이 없을 때 보낸 요청 — 스트림이 다시 붙으면 이 payload 로 한 번 더 보낸다. */
  redeliver?: Omit<AgentSessionRequestPayload, 'issued_at'>;
}

export interface RpcResponseBody {
  ok: boolean;
  result?: any;
  error?: string;
  code?: string;
}

const STATUS_SET: ReadonlySet<string> = new Set(AGENT_SESSION_STATUSES);
/** A session in one of these is mid-turn (or waiting on a decision inside the turn). */
const WORKING_STATUSES: ReadonlySet<string> = new Set(['starting', 'busy', 'awaiting_permission', 'awaiting_input']);
const EVENT_TYPE_SET: ReadonlySet<string> = new Set(AGENT_SESSION_EVENT_TYPES);
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CLI_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const CWD_MAX = 1024;
const TITLE_MAX = 200;
const MAX_PENDING = 200;
const LIVE_TTL_MS = 24 * 60 * 60_000;
/**
 * 매니저가 돌려준 오류 코드 → HTTP 상태. 목록에 없는 코드는 HOST_RPC_FAILED_STATUS(매니저 쪽 실패).
 * 502/504 를 쓰지 않는 이유는 common/host-rpc-status.ts — 앞단 Cloudflare 가 사유를 가린다.
 */
const RPC_ERROR_STATUS: Record<string, number> = {
  timeout: HOST_RPC_TIMEOUT_STATUS,
  not_found: 404,
  history_cursor_expired: 409,
  // local_image — 경로가 이미지 파일이 아니거나(415), 너무 크거나(413), 경로 모양이 틀렸다(400).
  invalid_path: 400,
  not_image: 415,
  too_large: 413,
  // local_video · local_model — 그 종류의 파일이 아니거나(415), 조각 시작이 파일 밖이다(416).
  not_video: 415,
  not_model: 415,
  bad_range: 416,
  preview_port_denied: 403,
  preview_invalid: 400,
  preview_busy: 429,
  session_busy: 409,
  file_exists: 409,
  file_too_large: 413,
  path_denied: 403,
};
// local_video · local_model 은 조각 하나(최대 8MiB)를 매니저 장비의 업링크로 올리는 시간까지 기다린다.
const RPC_TIMEOUT_MS = { list: 20_000, history: 40_000, info: 20_000, usage_limits: 20_000, session_options: 60_000, open: 120_000, new_conversation: 120_000, image: 30_000, local_image: 30_000, local_video: 60_000, local_model: 60_000, report_media: 60_000, web_preview: 30_000, workspace_list: 20_000, workspace_upload: 60_000, project_check: 150_000, mcp_check: 75_000, session_cleanup: 150_000 } as const;
/** 새 세션 선택지가 아직 하나도 없을 때 CLI 설정 조회가 첫 probe 를 기다리는 상한. */
const FIRST_CATALOG_WAIT_MS = 20_000;

/** 세션이 보고한 선택지를 저장할 때의 meta — 구버전 매니저 경로. probe 기록(실패·미지원)은 남긴다. */
function sessionReportMeta(previousRaw: string | null | undefined): string {
  const previous = parseKnownConfigMeta(previousRaw);
  return JSON.stringify({
    ...previous, source: 'session', at: new Date().toISOString(),
    fingerprint: undefined, credential_id: undefined, backend_profile_id: undefined, adapter: null,
  } satisfies KnownConfigMeta);
}

/**
 * 목록을 만든 어댑터 — 하트비트가 알린 어댑터(probe 를 시작할 때의 지문)와 매니저가 답한 코어(설치본을 쓸 때의
 * 경로). 화면 설명용이라 짧은 문자열만 받는다.
 */
function catalogAdapter(heartbeat: CatalogProbeRequest['adapter'], reply: unknown): CatalogAdapter | null {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
  const core = reply && typeof reply === 'object' ? text((reply as Record<string, unknown>).core) : null;
  if (!heartbeat && !core) return null;
  return { package: text(heartbeat?.package), version: text(heartbeat?.version), source: text(heartbeat?.source), core };
}

/**
 * 매니저 스트림이 없는 동안 보낸 요청 중 **다시 보내도 안전한 것**(읽기 전용). `open` 은 빠진다 —
 * 첫 요청이 실제로는 닿았을 수 있어 두 번 열면 세션 프로세스가 둘이 된다.
 */
const REDELIVERABLE_OPS: ReadonlySet<string> = new Set(['list', 'history', 'info', 'usage_limits', 'session_options', 'image', 'local_image', 'local_video', 'local_model', 'report_media', 'workspace_list']);
/** 답에 경로로 적은 파일 가운데 조각으로 읽는 것. `mime` 에 든 것만 그 이름으로 내보낸다. */
const LOCAL_FILE_KINDS = {
  video: { op: 'local_video', mime: /^video\/(mp4|webm|ogg)$/, outdated: 'Update the agent manager on this Runtime Host to play local videos.' },
  model: { op: 'local_model', mime: /^model\/(step|stl|3mf|gltf-binary|obj)$/, outdated: 'Update the agent manager on this Runtime Host to show 3D models.' },
} as const;
export type LocalFileKind = keyof typeof LOCAL_FILE_KINDS;
const WORKSPACE_FILE_MAX_BYTES = 5 * 1024 * 1024;

function workspaceName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('.')
    && Buffer.byteLength(value) <= 255 && !/[\/\\:\x00-\x1f\x7f]/.test(value);
}

function workspaceDirectory(path: unknown): string {
  if (typeof path !== 'string' || path.length > 4096 || (path !== '' && !path.split('/').every(workspaceName))) {
    throw new AgentSessionError(400, 'invalid_path');
  }
  return path;
}
/** 스트림이 붙은 뒤 재전송까지 — SSE 핸들러가 Observable 을 돌려주고 구독되기를 기다린다. */
const REDELIVER_DELAY_MS = 1_000;
/** 매니저 쪽 프로세스가 살아 있어야만 성립하는 상태 — 매니저가 "없다" 고 답하면 유령이다. */
const IN_FLIGHT_STATUSES: ReadonlySet<string> = new Set(['starting', 'ready', 'busy', 'awaiting_permission', 'awaiting_input']);
const CONFIG_ID_MAX = 128;
const ELICITATION_CONTENT_MAX_CHARS = 64_000;
/** prompt 가 `starting` 을 찍은 뒤 매니저가 open 을 끝내기까지 걸릴 수 있는 시간 — 그동안은 list 가 "없다" 고 해도 믿지 않는다. */
const STARTING_GRACE_MS = RPC_TIMEOUT_MS.open;
/** 라이브 모드를 매니저에게 다시 묻기까지의 간격 — 답이 없거나 프로세스가 없다고 답한 세션을 계속 묻지 않는다. */
const LIVE_MODE_PROBE_COOLDOWN_MS = 60_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function liveKey(managerId: string, cli: string, sessionId: string): string {
  return `${managerId}/${cli}/${sessionId}`;
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

export interface SessionSettingChange {
  setting: 'model' | 'effort';
  config_id: string;
  value: string;
  /** 선택지의 표시 이름(없으면 value). */
  label: string;
}

const SESSION_SETTING_CATEGORY = { model: 'model', effort: 'thought_level' } as const;

/**
 * 사람이나 에이전트가 말한 모델 · effort 를 세션 선택지의 값으로 고른다: value 그대로 → 대소문자 무시 value →
 * 표시 이름(공백 · `-` · `_` 무시, "Fable 5.2" = "fable5.2") 순. 맞는 것이 없으면 고를 수 있는 값을 알려 준다.
 */
export function resolveSessionSetting(options: AgentSessionConfigOption[], setting: 'model' | 'effort', raw: string): Omit<SessionSettingChange, 'setting'> {
  const option = options.find((o) => o.category === SESSION_SETTING_CATEGORY[setting] && o.type === 'select');
  if (!option) throw new AgentSessionError(409, 'setting_unsupported', `This session offers no ${setting} choice.`);
  const wanted = raw.trim();
  if (!option.options.length) return { config_id: option.config_id, value: wanted, label: wanted };
  const loose = (text: string) => text.toLowerCase().replace(/[\s_-]+/g, '');
  const hit = option.options.find((c) => c.value === wanted)
    ?? option.options.find((c) => c.value.toLowerCase() === wanted.toLowerCase())
    ?? option.options.find((c) => !!c.name && loose(c.name) === loose(wanted))
    ?? option.options.find((c) => loose(c.value) === loose(wanted));
  if (!hit) {
    const offered = option.options.map((c) => (c.name && c.name !== c.value ? `${c.value} (${c.name})` : c.value)).join(', ');
    throw new AgentSessionError(400, 'config_value_invalid', `"${wanted}" is not offered for ${option.name}. Choose one of: ${offered}.`);
  }
  return { config_id: option.config_id, value: hit.value, label: hit.name || hit.value };
}

/** 매니저가 보낸 config option 목록을 크기 상한 안에서 그대로 투영한다(알 수 없는 type/category 도 보존 — UI 가 무시). */
function normalizeConfigOptions(input: unknown): AgentSessionConfigOption[] {
  if (!Array.isArray(input)) return [];
  const out: AgentSessionConfigOption[] = [];
  for (const raw of input.slice(0, AGENT_SESSION_CONFIG_OPTIONS_MAX)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const configId = str(r.config_id, CONFIG_ID_MAX);
    if (!configId) continue;
    const options = Array.isArray(r.options)
      ? r.options.slice(0, AGENT_SESSION_CONFIG_OPTION_VALUES_MAX).map((o: any) => {
        // 모델 선택지마다 그 모델의 effort(새 세션 probe 가 어댑터에 물은 것) — effort 피커의 출처라 버리지 않는다.
        const efforts = cleanEffortLevels(o?.efforts);
        return {
          value: str(o?.value, 256),
          name: str(o?.name, 200) || str(o?.value, 256),
          ...(typeof o?.description === 'string' ? { description: o.description.slice(0, 1000) } : {}),
          ...(typeof o?.group === 'string' ? { group: o.group.slice(0, 200) } : {}),
          ...(efforts ? { efforts } : {}),
        };
      }).filter((o: { value: string }) => o.value)
      : [];
    out.push({
      config_id: configId,
      name: str(r.name, 200) || configId,
      ...(typeof r.description === 'string' ? { description: r.description.slice(0, 1000) } : {}),
      category: str(r.category, 64) || 'unknown',
      type: str(r.type, 32) || (typeof r.current_value === 'boolean' ? 'boolean' : 'select'),
      current_value: typeof r.current_value === 'boolean' ? r.current_value : typeof r.current_value === 'string' ? r.current_value.slice(0, 256) : null,
      options,
    });
  }
  return out;
}

/** 매니저가 보고한 계정 정보를 투영한다 — 모양이 어긋나면 통째로 null("모른다"). */
function normalizeAuth(input: unknown): AgentSessionAuth | null {
  if (!input || typeof input !== 'object') return null;
  const r = input as Record<string, unknown>;
  const source = r.source === 'credential' ? 'credential' : r.source === 'operator' ? 'operator' : null;
  if (!source) return null;
  const account = r.account && typeof r.account === 'object' ? (r.account as Record<string, unknown>) : null;
  const projected = account
    ? {
      ...(typeof account.email === 'string' ? { email: account.email.slice(0, 320) } : {}),
      ...(typeof account.organization === 'string' ? { organization: account.organization.slice(0, 200) } : {}),
      ...(typeof account.plan === 'string' ? { plan: account.plan.slice(0, 100) } : {}),
    }
    : null;
  return {
    source,
    kind: str(r.kind, 32) || 'unknown',
    label: str(r.label, 200),
    ...(typeof r.detail === 'string' && r.detail ? { detail: r.detail.slice(0, 200) } : {}),
    ...(projected && Object.keys(projected).length ? { account: projected } : {}),
  };
}

/** 매니저가 기록에서 읽은 실행 설정(`info` RPC) — 아는 칸의 문자열만 받는다. 빈 결과는 null("기록 없음"). */
function normalizeRecordSettings(input: unknown): AgentSessionRecordSettings | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const r = input as Record<string, unknown>;
  const out: AgentSessionRecordSettings = {};
  for (const key of AGENT_SESSION_RECORD_SETTING_KEYS) {
    const value = str(r[key], 200).trim();
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

/** `info` RPC 의 매니저 쪽 라이브 상태 — 세션을 고를 때 필요한 것만. */
export interface AgentSessionInfoLive {
  status: string | null;
  current_mode: string | null;
  available_modes: AgentSessionModeOption[];
  config_options: AgentSessionConfigOption[];
  logins_missing: string | null;
}

/** 턴이 진행 중일 때만 나오는 이벤트 타입 — 서버가 세션을 처음 보는 배치에서 상태를 추정하는 근거. */
const TURN_ONLY_EVENT_TYPES: ReadonlySet<string> = new Set(['text', 'reasoning', 'tool_call', 'tool_update', 'permission_request', 'elicitation_request', 'plan', 'usage']);

function inferStatusFromBatch(events: AgentSessionEventRecord[], patch?: ManagerStatePatch | null): string {
  if (patch && typeof patch.status === 'string' && STATUS_SET.has(patch.status)) return patch.status;
  const turn = events.filter((e) => e.type === 'turn').at(-1);
  if (turn) return turn.payload?.phase === 'finished' ? 'ready' : 'busy';
  if (events.some((e) => e.type === 'permission_request')) return 'awaiting_permission';
  if (events.some((e) => e.type === 'elicitation_request')) return 'awaiting_input';
  return events.some((e) => TURN_ONLY_EVENT_TYPES.has(e.type)) ? 'busy' : 'idle';
}

/**
 * 매니저가 세션을 닫느라 끊은 턴을 취소로 읽는다. 1.6.399 까지의 매니저는 취소한 턴이 끝나기 전에 연결을 닫아(Hermes ·
 * OpenCode) 그 턴을 오류로 알렸다. 매니저를 업데이트하는 것도 옛 매니저이므로, 매니저만 고치면 호스트마다 한 번 더 겪는다.
 * `acp_closed` 는 매니저가 스스로 연결을 닫았을 때만 나온다 — 어댑터가 죽은 것은 `acp_process_exited` 이고 그대로 오류다.
 */
function readClosedTurn(events: AgentSessionEventRecord[], patch?: ManagerStatePatch | null): { events: AgentSessionEventRecord[]; patch?: ManagerStatePatch | null } {
  const closed = events.find((e) => e.type === 'error' && e.payload?.code === 'acp_closed' && !!e.turn_id);
  const end = closed && events.find((e) => e.type === 'turn' && e.payload?.phase === 'finished' && e.turn_id === closed.turn_id);
  if (!end) return { events, patch }; // 시작하지 못한 프롬프트(`prompt_failed`)에는 끝난 턴이 없다
  return {
    events: events.filter((e) => e !== closed).map((e) => (e === end ? { ...e, payload: { ...e.payload, stop_reason: 'cancelled' } } : e)),
    patch: patch && {
      ...patch, status: patch.status === 'error' ? 'ready' : patch.status, last_error: null, last_error_code: null, reason: 'turn_finished',
    },
  };
}

function normalizeCommands(input: unknown): AgentSessionCommand[] {
  if (!Array.isArray(input)) return [];
  const out: AgentSessionCommand[] = [];
  for (const raw of input.slice(0, AGENT_SESSION_COMMANDS_MAX)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const name = str(r.name, 100).trim();
    if (!name) continue;
    out.push({
      name,
      description: str(r.description, 500),
      ...(typeof r.input_hint === 'string' && r.input_hint ? { input_hint: r.input_hint.slice(0, 200) } : {}),
    });
  }
  return out;
}

/**
 * Agent Session(CLI 직접 세션) — 상태 없는 중계자.
 *
 *   - 세션 목록/기록은 매니저에게 reverse RPC 로 묻는다(fs-browser 와 같은 패턴:
 *     `agent_session_request{request_id}` SSE → 매니저 REST 응답). 저장하지 않는다.
 *   - 살아 있는 세션의 상태(status/mode/driver)만 메모리에 두고, 매니저가 보내는
 *     스트림 이벤트를 driver(마지막으로 open/prompt 한 사용자)에게 SSE 로 흘린다.
 */
@Injectable()
export class AgentSessionsService implements OnModuleDestroy {
  private readonly pending = new Map<string, PendingRpc>();
  private readonly live = new Map<string, LiveState>();
  private liveRevision = 0;
  /** 매니저 id → Host 이름(읽은 적 있는 것). 매니저가 먼저 말을 거는 동기 경로가 이름을 쓰게. */
  private readonly hostNames = new Map<string, string>();
  /** 매니저 → (MCP 연결 참조값 → 세션 id). 새로 만든 세션의 MCP 연결은 세션 id 대신 참조값을 보낸다. */
  private readonly mcpRefs = new Map<string, Map<string, string>>();
  /** 세션 → 사용자의 답을 기다리는 요청들(`PendingSessionInteraction`). */
  private readonly awaiting = new Map<string, Map<string, PendingSessionInteraction>>();
  /** 세션 → 라이브 모드를 매니저에게 물은 때와, 아직 답을 기다리는 물음(`learnLiveMode`). */
  private readonly modeProbes = new Map<string, { at: number; pending?: Promise<void> }>();

  /**
   * 매니저 프로세스가 사라지면(재시작·self-update·하트비트 TTL) 그 장비의 세션 프로세스도
   * 함께 죽는다 — systemd 는 cgroup 전체에 SIGTERM 을 보내므로 매니저가 마지막 상태를 못
   * 보내는 경우가 흔하다. 메모리의 진행 중 상태를 그대로 두면 목록에 "Needs your approval"
   * 이 24시간(LIVE_TTL) 동안 남고 prompt 는 409 로 막힌다. 여기서 idle 로 되돌린다.
   */
  private readonly onInstanceUpdate = (event: any) => {
    const instance = event?.instance;
    if (!instance || instance.mode !== 'manager' || typeof instance.agent_id !== 'string') return;
    if (event.action === 'removed') {
      // 같은 identity 의 다른 프로세스(재시작 직후 supersede 는 이 시점에 아직 등록 전이다)
      if (this.managerRecords().some((r) => r.agent_id === instance.agent_id)) return;
      this.markHostOffline(instance.agent_id);
      return;
    }
    // registered / updated — 하트비트가 살아 있는 세션 전체 목록을 실어 오면 그것이 진실이다.
    if (Array.isArray(instance.agent_sessions)) this.reconcileWithHeartbeat(instance.agent_id, instance.agent_sessions);
    // 이 매니저의 Host 이름을 미리 알아 둔다 — 재시작 뒤 세션 이벤트가 먼저 와도 id 앞부분 대신 이름을 쓰게.
    if (!this.hostNames.has(instance.agent_id)) void this.managerName(instance.agent_id, '').catch(() => undefined);
  };

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(RuntimeHost) private readonly hosts: Repository<RuntimeHost>,
    @InjectRepository(AgentSessionCliSetting) private readonly settings: Repository<AgentSessionCliSetting>,
    @InjectRepository(Credential) private readonly credentials: Repository<Credential>,
    @InjectRepository(ClaudeBackendProfile) private readonly backendProfiles: Repository<ClaudeBackendProfile>,
    private readonly registry: InstanceRegistryService,
    private readonly hostModels: HostModelsService,
    private readonly logService: LogService,
    private readonly connectivity: AgentConnectivityRegistry,
  ) {
    activityEvents.on('agent_instance_update', this.onInstanceUpdate);
    this.offReachable = this.connectivity.onBecameReachable(this.onManagerReachable);
    // 호스트 모델 목록은 새 세션과 같은 실행 설정으로 매니저에 묻는다 — 그 설정과 RPC 가 여기 있다.
    this.hostModels.registerCatalogProber((request) => this.probeSessionOptions(request));
  }

  /**
   * 이 계정×호스트×CLI 로 **지금 새 세션을 열면** 어댑터가 내놓을 선택지를 매니저에 묻고 저장한다
   * (op `session_options` → ACP `session/options`, 세션은 만들지 않는다). 새 세션과 같은 실행 설정
   * (credential · backend profile · 기본값)을 실어 보내므로, 로그인에 따라 다른 모델 목록도 그대로 나온다.
   *
   * 실패하면 이전 목록을 그대로 두고 이유만 남긴다(`known_config_meta.error`) — 다음 자동 갱신은
   * CATALOG_RETRY_MS 뒤, 또는 실행 파일이 바뀐 뒤에 다시 묻는다. 어댑터가 `session/options` 를 모르면
   * 그 실행 파일 그대로인 동안은 세션이 보고한 목록을 쓴다(`unsupported`).
   */
  async probeSessionOptions(request: CatalogProbeRequest): Promise<void> {
    const { accountId, managerId, cli, fingerprint, reason, adapter } = request;
    const row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    const previous = parseKnownConfigMeta(row?.known_config_meta);
    const now = new Date().toISOString();
    let options: AgentSessionConfigOption[] | null = null;
    let meta: KnownConfigMeta;
    try {
      const execution = await this.executionFor(accountId, managerId, cli, null);
      const result = await this.rpc<{ config_options?: unknown; adapter?: unknown }>(managerId, cli, 'session_options', {
        account_id: accountId,
        credential_id: execution.credential_id,
        config_defaults: execution.config_defaults,
        runtime_profile: execution.runtime_profile,
      }, '');
      options = normalizeConfigOptions(result?.config_options);
      if (!options.some((o) => o.category === 'model' && o.options.length)) {
        throw new AgentSessionError(502, 'no_models', 'The adapter listed no models for a new session.');
      }
      meta = {
        source: 'probe', at: now, fingerprint, attempt_fingerprint: fingerprint,
        credential_id: row?.credential_id ?? null, backend_profile_id: row?.backend_profile_id ?? null,
        adapter: catalogAdapter(adapter, result?.adapter), unsupported: false, error: null, error_at: null,
      };
      this.logService.info('AgentSession', `session options ${managerId.slice(0, 8)}/${cli} (${reason}): ${options.find((o) => o.category === 'model')?.options.length ?? 0} models`);
    } catch (err: any) {
      const code = String(err?.code ?? '');
      const message = String(err?.message ?? err).slice(0, 500);
      // 어댑터가 session/options 를 모르는 것은 고칠 실패가 아니다 — 그 실행 파일인 동안 세션 보고를 쓴다는 표시만 남긴다.
      const unsupported = code === 'unsupported' || code === 'bad_request';
      meta = {
        ...previous, attempt_fingerprint: fingerprint, unsupported,
        error: unsupported ? null : message, error_at: unsupported ? null : now,
      };
      this.logService.warn('AgentSession', `session options ${managerId.slice(0, 8)}/${cli} (${reason}) failed: ${code || 'error'} ${message}`);
    }
    const serializedMeta = JSON.stringify(meta);
    if (row) {
      if (options) row.known_config_options = JSON.stringify(options);
      row.known_config_meta = serializedMeta;
      await this.settings.save(row);
      return;
    }
    await this.settings.save(this.settings.create({
      account_id: accountId, manager_id: managerId, cli, credential_id: null,
      default_config: '{}', known_config_options: options ? JSON.stringify(options) : '[]',
      known_config_meta: serializedMeta, updated_by: '',
    }));
  }

  private readonly offReachable: () => void;

  onModuleDestroy() {
    activityEvents.removeListener('agent_instance_update', this.onInstanceUpdate);
    this.offReachable();
  }

  /**
   * 매니저 스트림이 (다시) 붙었다 — 그 사이에 보낸 읽기 요청을 다시 보낸다.
   *
   * 서버가 재시작하면 매니저는 하트비트(HTTP)와 SSE 를 **따로** 다시 붙인다. 하트비트가 먼저면
   * 호스트는 "연결됨" 으로 보이고 화면이 곧바로 세션 목록을 묻는데, 그 요청은 SSE 로만 가므로
   * 아직 스트림이 없는 매니저에게는 **그냥 사라진다** — 20초 뒤 timeout 이고 사이드바는 그
   * 호스트를 빈 목록으로 남겼다(실측 2026-10-02 20:55 재시작: rolf 의 list 4건 전부 timeout).
   * 재전송하며 timeout 도 새로 잰다 — 남은 시간이 아니라 매니저가 실제로 받은 시점부터.
   */
  private readonly onManagerReachable = (managerId: string): void => {
    const timer = setTimeout(() => {
      for (const [requestId, entry] of this.pending) {
        if (entry.manager_id !== managerId || !entry.redeliver) continue;
        const payload = entry.redeliver;
        entry.redeliver = undefined;
        clearTimeout(entry.timer);
        entry.timer = this.armRpcTimer(requestId, entry.op, managerId, payload.cli, RPC_TIMEOUT_MS[entry.op as keyof typeof RPC_TIMEOUT_MS] ?? RPC_TIMEOUT_MS.list);
        this.logService.info('AgentSession', `rpc ${entry.op} redelivered after the Runtime Host stream reconnected (manager=${managerId.slice(0, 8)} cli=${payload.cli})`);
        this.emitRequest(payload);
      }
    }, REDELIVER_DELAY_MS);
    timer.unref?.();
  };

  // ─── Hosts ──────────────────────────────────────────────────────────────

  /** Presence is stamped from the authenticated host's owning account. */
  private managerRecords(): InstanceRecord[] {
    return this.registry.list().filter((r) => r.mode === 'manager');
  }

  async listHosts(accountId: string): Promise<AgentSessionHost[]> {
    const records = this.managerRecords().filter(r => !!accountId && r.account_id === accountId);
    const ids = Array.from(new Set(records.map((r) => r.agent_id)));
    const names = new Map<string, string>();
    if (ids.length) {
      // P4c-4: Host 이름으로 해소한다 (Agent 테이블 없음).
      const hostRows = await this.hosts.find({ where: { id: In(ids) } });
      for (const h of hostRows) {
        if (h.name && !names.has(h.id)) names.set(h.id, h.name);
      }
    }
    const settingsByHost = await this.cliSettingsMap(accountId, ids);
    // 같은 매니저 identity 로 여러 프로세스가 떠 있어도 host 는 하나로 보여준다.
    const byManager = new Map<string, AgentSessionHost>();
    for (const rec of records) {
      const clis = this.hostClis(rec);
      const existing = byManager.get(rec.agent_id);
      if (existing) {
        for (const cli of clis) if (!existing.clis.includes(cli)) existing.clis.push(cli);
        if (rec.last_seen_at > existing.last_seen_at) existing.last_seen_at = rec.last_seen_at;
        continue;
      }
      byManager.set(rec.agent_id, {
        manager_id: rec.agent_id,
        instance_id: rec.instance_id,
        hostname: rec.hostname,
        name: names.get(rec.agent_id) || rec.hostname,
        clis,
        plugin_version: rec.plugin_version,
        last_seen_at: rec.last_seen_at,
        cli_settings: settingsByHost.get(rec.agent_id) ?? {},
      });
    }
    return Array.from(byManager.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  private hostClis(rec: InstanceRecord): string[] {
    // 매니저가 직접 보고한 값이 우선(ACP 어댑터 존재 여부까지 본 것). 구버전 매니저는
    // 설치된 CLI 어댑터 중 세션이 되는 것만 추린다.
    const reported = rec.acp_session_clis;
    const base = Array.isArray(reported) && reported.length
      ? reported
      : (rec.cli_adapters || []).filter((cli) => ACP_SESSION_CLIS.has(cli));
    return Array.from(new Set(base.filter((cli) => ACP_SESSION_CLIS.has(cli))));
  }

  private requireHost(accountId: string, managerId: string, cli: string): InstanceRecord {
    if (!CLI_RE.test(cli)) throw new AgentSessionError(400, 'cli_invalid');
    const rec = this.managerRecords().find((r) => r.agent_id === managerId);
    if (!rec) throw new AgentSessionError(404, 'host_offline', 'This Runtime Host is not connected right now.');
    if (!accountId || rec.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    if (!this.hostClis(rec).includes(cli)) {
      throw new AgentSessionError(409, 'cli_unsupported', `Runtime Host ${rec.hostname} has no ACP session adapter for ${cli}.`);
    }
    return rec;
  }

  private async managerName(managerId: string, fallback: string): Promise<string> {
    // P4c-4: Host 이름으로 해소한다 (Agent 테이블 없음).
    const host = await this.hosts.findOne({ where: { id: managerId } });
    if (host?.name) this.hostNames.set(managerId, host.name);
    return host?.name || fallback;
  }

  /**
   * 매니저가 먼저 말을 거는 경로(서버 재시작 뒤의 이벤트 중계·상태 패치)는 동기라 Host 이름을 그 자리에서 못 읽는다.
   * 알아 둔 이름이 있으면 그것을, 없으면 일단 id 앞부분으로 만들고 이름을 읽어 고친다 — 예전에는 id 앞부분이 그대로
   * 남아 operator 보고가 "9a5c9625 / Codex" 로 나갔다(2026-10-05 실측).
   */
  private createStateFromManager(managerId: string, cli: string, sessionId: string, seed: { cwd: string; title: string; status: string; driver_user_id: string | null }): LiveState {
    const known = this.hostNames.get(managerId);
    const state = this.createState(managerId, known ?? managerId.slice(0, 8), cli, sessionId, seed);
    if (!known) {
      void this.managerName(managerId, state.manager_name)
        .then((name) => { state.manager_name = name; })
        .catch(() => undefined);
    }
    return state;
  }

  // ─── CLI 설정 (credential 바인딩) ──────────────────────────────────────

  private async executionFor(accountId: string, managerId: string, cli: string, sessionId?: string | null, newLogin?: string | null) {
    const repo = this.dataSource.getRepository(AgentSessionExecution);
    const existing = sessionId ? await repo.findOne({ where: { manager_id: managerId, cli, session_id: sessionId } }) : null;
    if (existing && existing.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    if (existing) return {
      account_id: existing.account_id,
      session_check_paused: existing.session_check_paused,
      credential_id: existing.credential_id,
      credential_override: existing.credential_override,
      config_defaults: this.parseDefaults(existing.config_defaults),
      runtime_profile: existing.runtime_profile ? JSON.parse(existing.runtime_profile) as CliRuntimeProfile : null,
    };
    const execution = {
      account_id: accountId,
      session_check_paused: false,
      credential_id: newLogin !== undefined ? newLogin : await this.boundCredentialId(accountId, managerId, cli),
      credential_override: newLogin !== undefined,
      config_defaults: await this.configDefaultsFor(accountId, managerId, cli) || {},
      runtime_profile: await this.backendProfileFor(accountId, managerId, cli),
    };
    if (sessionId) {
      await this.pinExecution(managerId, cli, sessionId, execution);
      // Concurrent opens must use the settings of the first successful claim.
      return this.executionFor(accountId, managerId, cli, sessionId);
    }
    return execution;
  }

  private async setSessionCheckPaused(accountId: string, managerId: string, cli: string, sessionId: string, paused: boolean): Promise<void> {
    const changed = await this.dataSource.transaction(async manager => {
      const executions = manager.getRepository(AgentSessionExecution);
      const address = { manager_id: managerId, cli, session_id: sessionId };
      const result = await executions.update({ ...address, account_id: accountId, session_check_paused: !paused }, { session_check_paused: paused });
      if (!result.affected && paused) {
        const existing = await executions.findOne({ where: address, select: ['account_id'] });
        if (existing && existing.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
      }
      return result.affected;
    });
    if (changed) await flushSqljs(this.dataSource, true);
  }

  /** 남은 일을 찾는 세션 점검에서 뺀다 — AWB 가 스스로 끝까지 살피는 세션. 사용자가 그 세션에 직접 쓰면 다시 들어온다. */
  leaveOutOfSessionChecks(accountId: string, managerId: string, cli: string, sessionId: string): Promise<void> {
    return this.setSessionCheckPaused(accountId, managerId, cli, sessionId, true);
  }

  private async pinExecution(managerId: string, cli: string, sessionId: string, execution: {
    account_id: string; credential_id: string | null; credential_override: boolean; config_defaults: Record<string, string | boolean>; runtime_profile: CliRuntimeProfile | null;
  }): Promise<void> {
    await this.dataSource.getRepository(AgentSessionExecution).createQueryBuilder().insert().values({
      manager_id: managerId, cli, session_id: sessionId, account_id: execution.account_id,
      credential_id: execution.credential_id, credential_override: execution.credential_override, config_defaults: JSON.stringify(execution.config_defaults),
      runtime_profile: execution.runtime_profile ? JSON.stringify(execution.runtime_profile) : null,
    }).orIgnore().execute();
  }

  private async rememberExecutionOption(managerId: string, cli: string, sessionId: string, key: string, value: string | boolean, clearLaunchPermission = false): Promise<void> {
    await this.dataSource.transaction(async manager => {
      const binding = await manager.getRepository(AgentSessionExecution).findOne({
        where: { manager_id: managerId, cli, session_id: sessionId },
        ...(this.dataSource.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!binding) return;
      const defaults = this.parseDefaults(binding.config_defaults);
      defaults[key] = value;
      if (clearLaunchPermission) delete defaults.__permission_mode;
      await manager.getRepository(AgentSessionExecution).update(binding.id, { config_defaults: JSON.stringify(defaults) });
    });
  }

  /** `default_config` 컬럼 파싱 — 형식이 깨졌으면 빈 값으로 본다(설정 하나 때문에 세션을 막지 않는다). */
  private parseDefaults(raw: string | null | undefined): Record<string, string | boolean> {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, string | boolean> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (!k || k.length > CONFIG_ID_MAX) continue;
        if (typeof v === 'boolean') out[k] = v;
        else if (typeof v === 'string' && v.length <= 256) out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  private parseKnownOptions(raw: string | null | undefined): AgentSessionConfigOption[] {
    if (!raw) return [];
    try {
      return normalizeConfigOptions(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  private backendRef(profile: CliRuntimeProfile, name: string): AgentSessionBackendRef {
    return { id: profile.id, name, protocol: profile.protocol, model: profile.model, base_url: profile.base_url };
  }

  /** 인스턴스 전역 backend profile 목록(계정 계층 없음 — claude-backend-registry 와 같은 규약). */
  private async backendProfileList(): Promise<Array<{ runtime: CliRuntimeProfile; name: string }>> {
    const rows = await this.backendProfiles.find();
    const out: Array<{ runtime: CliRuntimeProfile; name: string }> = [];
    for (const row of rows) {
      try {
        out.push({ runtime: profileEntityToRuntime(row), name: row.name });
      } catch (err: any) {
        // 깨진 프로필 하나가 세션 설정 화면 전체를 막지 않게 한다.
        this.logService.warn('AgentSession', `Claude backend profile ${row.id} is unusable: ${err?.message ?? err}`);
      }
    }
    return out;
  }

  /**
   * 이 호스트×CLI 에 고른 backend profile. **전역 기본값으로 떨어지지 않는다** — 세션은 장비의 CLI 를
   * 그대로 모는 표면이라, 고르지 않았는데 다른 엔드포인트로 조용히 돌아가면 안 된다(디스패치 경로와 다른 점).
   */
  private async backendProfileFor(accountId: string, managerId: string, cli: string): Promise<CliRuntimeProfile | null> {
    if (!BACKEND_PROFILE_CLIS.has(cli)) return null;
    const row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    const pinned = row?.backend_profile_id;
    if (!pinned) return null;
    const found = (await this.backendProfileList()).find((p) => p.runtime.id === pinned);
    if (!found) {
      this.logService.warn('AgentSession', `Claude backend profile "${pinned}" pinned for ${managerId.slice(0, 8)}/${cli} no longer exists — sessions open on the CLI default`);
      return null;
    }
    return found.runtime;
  }

  /** 이 호스트×CLI 의 기억된 설정. 세션을 열 때 payload 에 실어 매니저가 다시 건다. */
  private async configDefaultsFor(accountId: string, managerId: string, cli: string): Promise<Record<string, string | boolean> | undefined> {
    const row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    const defaults = this.parseDefaults(row?.default_config);
    return Object.keys(defaults).length ? defaults : undefined;
  }

  /**
   * 사용자가 고른 설정을 기억한다 — 어댑터 프로세스는 유휴 회수·재시작마다 기본값으로 돌아가므로,
   * 기억해 두지 않으면 "갔다가 돌아오면 또 default" 가 된다. row 가 없으면 만든다(credential 없이도 유효).
   */
  private async rememberDefault(accountId: string, managerId: string, cli: string, key: string, value: string | boolean, userId: string, clearLaunchPermission = false): Promise<void> {
    const row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    const next = { ...this.parseDefaults(row?.default_config), [key]: value };
    if (clearLaunchPermission) delete next.__permission_mode;
    if (row) {
      row.default_config = JSON.stringify(next);
      row.updated_by = userId;
      await this.settings.save(row);
      return;
    }
    await this.settings.save(this.settings.create({
      account_id: accountId, manager_id: managerId, cli, credential_id: null,
      default_config: JSON.stringify(next), known_config_options: '[]', updated_by: userId,
    }));
  }

  /** 어댑터가 알려 준 선택지를 캐시한다 — 새 세션 모달이 세션 없이도 고를 수 있게. */
  private async rememberKnownOptions(managerId: string, cli: string, options: AgentSessionConfigOption[]): Promise<void> {
    if (!options.length) return;
    const serialized = JSON.stringify(options);
    const rows = await this.settings.find({ where: { manager_id: managerId, cli } });
    for (const row of rows) {
      if (row.known_config_options === serialized) continue;
      row.known_config_options = serialized;
      row.known_config_meta = sessionReportMeta(row.known_config_meta);
      await this.settings.save(row);
    }
  }

  private credentialRef(cred: Credential): AgentSessionCredentialRef {
    return { id: cred.id, name: cred.name, provider: cred.provider, scope: cred.account_id === null ? 'global' : 'account' };
  }

  /** 계정에서 보이는(자기 것 + global) credential 중 이 CLI 와 호환되는 것. */
  async sessionCredentialChoices(accountId: string, cli: string): Promise<AgentSessionCredentialRef[]> {
    const prefix = SESSION_CLI_CREDENTIAL_PREFIX[cli];
    if (!prefix) return [];
    const rows = await this.credentials.find({
      select: ['id', 'name', 'provider', 'account_id'],
      where: [
        { account_id: accountId, provider: Like(`${prefix}%`) },
        { account_id: IsNull(), provider: Like(`${prefix}%`) },
      ],
      order: { name: 'ASC' },
    });
    return rows.filter(c => c.provider.startsWith(prefix)).map(c => this.credentialRef(c));
  }

  private async cliSettingsMap(accountId: string, managerIds: string[]): Promise<Map<string, Record<string, AgentSessionCredentialRef | null>>> {
    const out = new Map<string, Record<string, AgentSessionCredentialRef | null>>();
    if (!managerIds.length) return out;
    const rows = await this.settings.find({ where: { account_id: accountId, manager_id: In(managerIds) } });
    const credIds = Array.from(new Set(rows.map((r) => r.credential_id).filter((x): x is string => !!x)));
    const creds = new Map<string, Credential>();
    if (credIds.length) {
      for (const c of await this.credentials.find({ where: { id: In(credIds) } })) creds.set(c.id, c);
    }
    for (const row of rows) {
      const bucket = out.get(row.manager_id) ?? {};
      const cred = row.credential_id ? creds.get(row.credential_id) : undefined;
      bucket[row.cli] = cred ? this.credentialRef(cred) : null;
      out.set(row.manager_id, bucket);
    }
    return out;
  }

  // P4c-4: RuntimeHost 행이 세션 Host 다 (Agent 테이블 없음).
  private async requireManagerAgent(accountId: string, managerId: string): Promise<{ id: string; name: string }> {
    const host = await this.hosts.findOne({ where: { id: managerId } });
    if (host && (!accountId || host.account_id !== accountId || !host.is_active)) throw new AgentSessionError(403, 'account_access_denied');
    if (host) return { id: host.id, name: host.name };
    throw new AgentSessionError(404, 'host_unknown', 'No Runtime Host with this id.');
  }

  private launchOptions(managerId: string, cli: string): AgentSessionConfigOption[] {
    return this.managerRecords().find((r) => r.agent_id === managerId)?.session_launch_options?.[cli] ?? [];
  }

  /** 이 호스트가 그 실행 옵션의 그 값을 받나 — 옵션을 모르는 예전 매니저면 false. */
  offersLaunchOption(managerId: string, cli: string, key: string, value: string): boolean {
    return this.launchOptions(managerId, cli).some((o) => o.config_id === key && o.options.some((v) => v.value === value));
  }

  /** 이 호스트가 새 세션을 그 권한 모드로 열 수 있나 — 모드를 고를 수 없는 예전 매니저면 false. */
  offersPermissionMode(managerId: string, cli: string, mode: string): boolean {
    return this.offersLaunchOption(managerId, cli, '__permission_mode', mode);
  }

  /** 사람 없이 도는 세션을 그 호스트의 CLI 로 열 수 없는 까닭. 열 수 있거나, 호스트가 이어져 있지 않아 아직 모르면 null. */
  unattendedProblem(managerId: string, cli: string): UnattendedProblem | null {
    const modes = cliDescriptor(cli)?.sessions.unattended_modes ?? [];
    if (!modes.length) return 'cli_not_unattended';
    const records = this.managerRecords().filter((r) => r.agent_id === managerId);
    if (!records.length) return null;
    if (!records.some((rec) => this.hostClis(rec).includes(cli))) return 'cli_not_on_host';
    return modes.some((mode) => this.offersPermissionMode(managerId, cli, mode)) ? null : 'manager_too_old';
  }

  private executionRevision(execution: { credential_id: string | null; credential_override: boolean; config_defaults: Record<string, string | boolean>; runtime_profile: CliRuntimeProfile | null }): string {
    return createHash('sha256').update(JSON.stringify(execution)).digest('hex');
  }

  private async sessionSettingsExecution(accountId: string, managerId: string, cli: string, sessionId: string) {
    const row = await this.dataSource.getRepository(AgentSessionExecution).findOne({ where: { manager_id: managerId, cli, session_id: sessionId } });
    if (row && row.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    const defaults = row ? null : await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    const execution = {
      credential_id: row ? row.credential_id : defaults?.credential_id ?? null,
      credential_override: row?.credential_override ?? false,
      config_defaults: this.parseDefaults(row ? row.config_defaults : defaults?.default_config),
      runtime_profile: row ? (row.runtime_profile ? JSON.parse(row.runtime_profile) as CliRuntimeProfile : null)
        : await this.backendProfileFor(accountId, managerId, cli),
    };
    return { row, execution };
  }

  /** Read only: opening or cancelling the menu must not create an execution binding. */
  async getSessionSettings(accountId: string, managerId: string, cli: string, sessionId: string) {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const choices = await this.getCliSettings(accountId, managerId, cli);
    const { execution } = await this.sessionSettingsExecution(accountId, managerId, cli, sessionId);
    const profile = execution.runtime_profile;
    return {
      ...choices,
      session_id: sessionId,
      credential_id: execution.credential_id,
      credential: choices.candidates.find((c) => c.id === execution.credential_id) ?? null,
      backend: profile ? this.backendRef(profile, choices.backend_candidates.find((b) => b.id === profile.id)?.name ?? profile.id) : null,
      default_config: execution.config_defaults,
      // A saved session workspace cannot change its Git workflow on resume.
      launch_options: choices.launch_options.filter((o) => o.config_id !== '__git_workflow'),
      revision: this.executionRevision(execution),
    };
  }

  private async changeSessionSettingsForRestart(accountId: string, managerId: string, cli: string, sessionId: string, input: Record<string, unknown>) {
    if (Object.keys(input).some((key) => !['credential_id', 'backend_profile_id', 'config_overrides', 'expected_revision'].includes(key))) {
      throw new AgentSessionError(400, 'session_settings_invalid');
    }
    const { row, execution } = await this.sessionSettingsExecution(accountId, managerId, cli, sessionId);
    if (input.expected_revision !== this.executionRevision(execution)) {
      throw new AgentSessionError(409, 'session_settings_changed', 'The session settings changed. Reload the settings and try again.');
    }
    if ('credential_id' in input) {
      if (input.credential_id !== null && (typeof input.credential_id !== 'string' || !input.credential_id.trim())) throw new AgentSessionError(400, 'credential_invalid');
      execution.credential_id = input.credential_id === null ? null : (input.credential_id as string).trim();
      execution.credential_override = true;
    }
    if ('backend_profile_id' in input) {
      if (!BACKEND_PROFILE_CLIS.has(cli)) throw new AgentSessionError(409, 'backend_unsupported');
      if (input.backend_profile_id !== null && (typeof input.backend_profile_id !== 'string' || !input.backend_profile_id.trim())) throw new AgentSessionError(400, 'backend_profile_invalid');
      const profile = input.backend_profile_id === null ? null
        : (await this.backendProfileList()).find((p) => p.runtime.id === input.backend_profile_id)?.runtime;
      if (profile === undefined) throw new AgentSessionError(404, 'backend_profile_not_found');
      execution.runtime_profile = profile;
    }
    await this.assertSessionCredential(accountId, cli, execution);
    if ('config_overrides' in input) {
      const patch = input.config_overrides;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.keys(patch).some((key) => key === '__git_workflow' || !this.launchOptions(managerId, cli).some((o) => o.config_id === key))) {
        throw new AgentSessionError(400, 'session_settings_invalid', 'Only editable process launch options can be changed on restart.');
      }
      execution.config_defaults = this.mergeConfig(managerId, cli, execution.config_defaults, patch);
      if ('__permission_mode' in patch) {
        delete execution.config_defaults.__mode;
        const choices = await this.getCliSettings(accountId, managerId, cli);
        for (const option of choices.known_config_options.filter((o) => o.category === 'mode')) delete execution.config_defaults[option.config_id];
      }
    }
    const repo = this.dataSource.getRepository(AgentSessionExecution);
    const values = { credential_id: execution.credential_id, credential_override: execution.credential_override,
      config_defaults: JSON.stringify(execution.config_defaults), runtime_profile: execution.runtime_profile ? JSON.stringify(execution.runtime_profile) : null };
    if (row) {
      const updated = await repo.update({ id: row.id, account_id: accountId, credential_id: row.credential_id ?? IsNull(),
        credential_override: row.credential_override, config_defaults: row.config_defaults, runtime_profile: row.runtime_profile ?? IsNull() }, values);
      if (updated.affected !== 1) throw new AgentSessionError(409, 'session_settings_changed', 'The session settings changed. Reload the settings and try again.');
    } else {
      // A concurrent first open wins; never replace the execution it just claimed.
      try { await repo.insert({ account_id: accountId, manager_id: managerId, cli, session_id: sessionId, ...values }); }
      catch (error: any) {
        if (await repo.findOne({ where: { manager_id: managerId, cli, session_id: sessionId } })) throw new AgentSessionError(409, 'session_settings_changed');
        throw error;
      }
    }
    return { account_id: accountId, ...execution };
  }

  /** A login chosen for one session: visible to the account, made for this CLI, and the one its backend expects. */
  private async assertSessionCredential(accountId: string, cli: string, execution: { credential_id: string | null; runtime_profile: CliRuntimeProfile | null }) {
    if (execution.credential_id) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(execution.credential_id)) throw new AgentSessionError(400, 'credential_invalid');
      const cred = await this.credentials.findOne({ where: { id: execution.credential_id } });
      if (!cred || (cred.account_id !== null && cred.account_id !== accountId)) throw new AgentSessionError(404, 'credential_not_found');
      const prefix = SESSION_CLI_CREDENTIAL_PREFIX[cli];
      if (!prefix) throw new AgentSessionError(409, 'credential_unsupported');
      if (!cred.provider.startsWith(prefix)) throw new AgentSessionError(400, 'credential_provider_mismatch');
    }
    if (execution.runtime_profile?.credential_ref && execution.runtime_profile.credential_ref !== execution.credential_id) {
      throw new AgentSessionError(409, 'backend_credential_mismatch', 'This backend requires a different credential. Select a matching credential and backend.');
    }
  }

  private mergeConfig(managerId: string, cli: string, current: Record<string, string | boolean>, patch: unknown) {
    try { return mergeSessionConfig(current, patch, this.launchOptions(managerId, cli)); }
    catch (error: any) { throw new AgentSessionError(400, 'config_value_invalid', error.message); }
  }

  async getCliSettings(accountId: string, managerId: string, cli: string): Promise<AgentSessionCliSettings> {
    if (!CLI_RE.test(cli)) throw new AgentSessionError(400, 'cli_invalid');
    await this.requireManagerAgent(accountId, managerId);
    // 새 세션 선택지가 지금 이 호스트의 실행 파일·로그인의 것인지 확인한다(아니면 매니저에 다시 묻는다).
    // 아직 하나도 없을 때만 잠깐 기다리고, 그 밖에는 지금 목록으로 답하고 뒤에서 갱신한다.
    const catalog = this.hostModels.ensureCatalog(accountId, managerId, cli);
    let row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    if (!this.parseKnownOptions(row?.known_config_options).length && this.hostModels.listsFromProbes(managerId, cli)) {
      await Promise.race([catalog, new Promise((resolve) => setTimeout(resolve, FIRST_CATALOG_WAIT_MS).unref?.())]);
      row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    }
    const candidates = await this.sessionCredentialChoices(accountId, cli);
    const current = row?.credential_id ? candidates.find((c) => c.id === row.credential_id) ?? null : null;
    const cached = this.parseKnownOptions(row?.known_config_options);
    const supportsBackend = BACKEND_PROFILE_CLIS.has(cli);
    const backends = supportsBackend ? await this.backendProfileList() : [];
    const pinnedBackend = row?.backend_profile_id
      ? backends.find((b) => b.runtime.id === row.backend_profile_id) ?? null
      : null;
    const knownOptions = this.withModelFallback(cached.length ? cached : this.liveConfigOptions(managerId, cli), managerId, cli);
    const launchOptions = this.launchOptions(managerId, cli);
    const defaults = this.parseDefaults(row?.default_config);
    // Preserve a saved legacy approval choice when upgrading to the launch selector.
    if (defaults.__permission_mode === undefined) {
      const legacyMode = knownOptions.filter((o) => o.category === 'mode').map((o) => defaults[o.config_id]).find((v) => typeof v === 'string') ?? defaults.__mode;
      if (typeof legacyMode === 'string' && launchOptions.find((o) => o.config_id === '__permission_mode')?.options.some((o) => o.value === legacyMode)) defaults.__permission_mode = legacyMode;
    }
    return {
      manager_id: managerId,
      cli,
      supports_credential: !!SESSION_CLI_CREDENTIAL_PREFIX[cli],
      credential_id: row?.credential_id ?? null,
      credential: current,
      candidates,
      supports_backend: supportsBackend,
      backend: pinnedBackend ? this.backendRef(pinnedBackend.runtime, pinnedBackend.name) : null,
      backend_candidates: backends.map((b) => this.backendRef(b.runtime, b.name)),
      default_config: defaults,
      launch_options: launchOptions,
      // 선택지의 출처는 셋이고, 아래로 갈수록 덜 구체적이다:
      //   1) 이 호스트×CLI 로 세션을 열었을 때 캐시해 둔 ACP configOptions (가장 정확 — 표시 이름·현재값 포함)
      //   2) 지금 살아 있는 세션이 아는 선택지 (서버 재시작 직후)
      //   3) 단일 출처(HostModelsService)의 모델 목록으로 합성한 model 옵션 (세션을 한 번도 연 적 없는 조합)
      // 3번이 없던 동안에는 "처음 쓰는 호스트×CLI 면 모델을 못 고른다" 가 됐고, 사용자 눈에는
      // 되는 조합과 안 되는 조합이 뒤섞인 것처럼 보였다.
      known_config_options: knownOptions,
      updated_at: row ? new Date(row.updated_at).toISOString() : null,
    };
  }

  async setCliSettings(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    credentialIdInput: unknown,
    defaultConfigInput?: unknown,
    backendProfileInput?: unknown,
  ): Promise<AgentSessionCliSettings> {
    if (!CLI_RE.test(cli)) throw new AgentSessionError(400, 'cli_invalid');
    await this.requireManagerAgent(accountId, managerId);
    const prefix = SESSION_CLI_CREDENTIAL_PREFIX[cli];
    const credentialId = typeof credentialIdInput === 'string' && credentialIdInput.trim() ? credentialIdInput.trim() : null;
    if (credentialId) {
      if (!prefix) throw new AgentSessionError(409, 'credential_unsupported', `${cli} sessions cannot take an AWB credential yet.`);
      const cred = await this.credentials.findOne({ where: { id: credentialId } });
      if (!cred || (cred.account_id !== null && cred.account_id !== accountId)) {
        throw new AgentSessionError(404, 'credential_not_found', 'Credential not found in this account.');
      }
      if (!cred.provider.startsWith(prefix)) {
        throw new AgentSessionError(400, 'credential_provider_mismatch', `A ${cli} session needs a ${prefix}* credential, got ${cred.provider}.`);
      }
    }
    // backend profile — undefined 는 "건드리지 않음", null/'' 은 핀 해제, 그 외는 전역 목록에 있어야 한다.
    let backendProfileId: string | null | undefined;
    if (backendProfileInput !== undefined) {
      const raw = typeof backendProfileInput === 'string' ? backendProfileInput.trim() : '';
      if (!raw) backendProfileId = null;
      else {
        if (!BACKEND_PROFILE_CLIS.has(cli)) throw new AgentSessionError(409, 'backend_unsupported', `${cli} sessions cannot take a Claude backend profile.`);
        const known = (await this.backendProfileList()).some((b) => b.runtime.id === raw);
        if (!known) throw new AgentSessionError(404, 'backend_profile_not_found', `Claude backend profile "${raw}" does not exist.`);
        backendProfileId = raw;
      }
    }
    const existing = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    // `default_config` 는 **부분 갱신**이다 — 모달이 approval 모드만 보내도 기억된 모델 선택이 날아가면 안 된다.
    // 값이 null 이면 그 키를 지운다(= 어댑터 기본값으로 되돌린다).
    const patch = defaultConfigInput && typeof defaultConfigInput === 'object' && !Array.isArray(defaultConfigInput)
      ? (defaultConfigInput as Record<string, unknown>)
      : null;
    const mergeDefaults = (current: string | null | undefined): string => {
      if (!patch) return current ?? '{}';
      const next = this.mergeConfig(managerId, cli, this.parseDefaults(current), patch);
      return JSON.stringify(next);
    };
    if (existing) {
      existing.credential_id = credentialId;
      existing.default_config = mergeDefaults(existing.default_config);
      if (backendProfileId !== undefined) existing.backend_profile_id = backendProfileId;
      existing.updated_by = userId;
      await this.settings.save(existing);
    } else {
      await this.settings.save(this.settings.create({
        account_id: accountId, manager_id: managerId, cli, credential_id: credentialId,
        backend_profile_id: backendProfileId ?? null,
        default_config: mergeDefaults('{}'), known_config_options: '[]', updated_by: userId,
      }));
    }
    this.logService.info('AgentSession', `cli settings ${managerId.slice(0, 8)}/${cli}: credential=${credentialId ? credentialId.slice(0, 8) : 'none'} by ${userId.slice(0, 8)}`);
    return this.getCliSettings(accountId, managerId, cli);
  }

  /** 지금 살아 있는 이 호스트×CLI 세션 중 가장 최근 것이 아는 설정 선택지. */
  /**
   * 선택지 목록에 model 옵션이 없으면 단일 출처(HostModelsService)의 목록으로 하나 합성해 덧붙인다.
   *
   * ACP 가 주는 값과 어댑터 `listModels()` 가 주는 값은 **같은 id 형식**이다(rolf 실측:
   * claude `opus/sonnet/haiku`, codex `gpt-6-astra…`, opencode `opencode/big-pickle`). 그래서
   * 여기서 합성한 값을 그대로 `session/set_config_option` 에 넘겨도 어댑터가 받아들인다.
   *
   * Model choices and names come exclusively from HostModelsService. An older
   * account's cached option must not add retired choices or change their order.
   */
  private withModelFallback(
    options: AgentSessionConfigOption[],
    managerId: string,
    cli: string,
  ): AgentSessionConfigOption[] {
    const models = this.heartbeatModels(managerId, cli);
    if (!models.length) return options;
    const labels = this.hostModels.labelsFor(managerId, cli);
    // 모델마다의 effort 도 같은 출처(HostModelsService.effortsFor)에서 싣는다 — 계정에 캐시된 옛 선택지의 것이 아니라.
    const efforts = this.hostModels.effortsFor(managerId, cli)?.models ?? {};
    const choice = (value: string) => ({
      value,
      name: labels[value] ?? value,
      ...(Object.prototype.hasOwnProperty.call(efforts, value) ? { efforts: [...efforts[value]] } : {}),
    });
    const idx = options.findIndex((o) => o.category === 'model');
    if (idx !== -1) {
      const existing = options[idx];
      return options.map((o, i) => (i === idx ? { ...existing, options: models.map(choice) } : o));
    }
    return [
      ...options,
      {
        config_id: 'model',
        name: 'Model',
        description: 'Models reported by this Runtime Host’s session adapter.',
        category: 'model',
        type: 'select',
        current_value: null,
        options: models.map(choice),
      },
    ];
  }

  /**
   * 이 host×cli 의 모델 목록. 하트비트를 직접 읽지 않고 단일 출처(HostModelsService)에
   * 물어본다 — 그래야 이 화면과 Agent 다이얼로그·팀 슬롯이 **같은 목록**을 본다.
   * 반대 방향(이 세션이 ACP 로 알게 된 목록)은 `noteObservedModels` 로 그 출처에
   * 흘려보낸다.
   */
  private heartbeatModels(managerId: string, cli: string): string[] {
    return this.hostModels.modelsFor(managerId, cli);
  }

  private liveConfigOptions(managerId: string, cli: string): AgentSessionConfigOption[] {
    let best: LiveState | null = null;
    for (const state of this.live.values()) {
      if (state.manager_id !== managerId || state.cli !== cli || !state.config_options.length) continue;
      if (!best || state.updated_at > best.updated_at) best = state;
    }
    return best?.config_options ?? [];
  }

  private async boundCredentialId(accountId: string, managerId: string, cli: string): Promise<string | null> {
    const row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    const credentialId = row?.credential_id ?? null;
    if (!credentialId) return null;
    const cred = await this.credentials.findOne({ where: { id: credentialId } });
    if (!cred || (cred.account_id !== null && cred.account_id !== accountId)) {
      throw new AgentSessionError(404, 'credential_not_found', 'The credential selected in CLI settings is unavailable. Select an available credential or the host\'s own login, then save the settings.');
    }
    const prefix = SESSION_CLI_CREDENTIAL_PREFIX[cli];
    if (!prefix || !cred.provider.startsWith(prefix)) {
      throw new AgentSessionError(400, 'credential_provider_mismatch', 'The credential selected in CLI settings no longer matches this CLI. Select a matching credential and save the settings.');
    }
    return credentialId;
  }

  /** Recovery for a deleted credential; the rebinding itself is the one `restart` does. */
  async repairCredential(accountId: string, userId: string, managerId: string, cli: string, sessionId: string): Promise<AgentSessionLiveSnapshot> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const repo = this.dataSource.getRepository(AgentSessionExecution);
    const execution = await repo.findOne({ where: { manager_id: managerId, cli, session_id: sessionId } });
    // A native session can fail on an unavailable default before its first
    // execution is pinned. Once the default is fixed, a normal open claims it.
    if (!execution) return this.openSession(accountId, userId, managerId, cli, { session_id: sessionId });
    if (execution.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    if (!execution.credential_id || await this.credentials.findOne({ where: { id: execution.credential_id } })) {
      throw new AgentSessionError(409, 'credential_still_available', 'This session\'s login is still available and cannot be replaced by credential recovery.');
    }
    const state = this.live.get(liveKey(managerId, cli, sessionId));
    if (state && !agentSessionAcceptsPrompt(state.status)) {
      throw new AgentSessionError(409, 'session_busy', 'Wait for the session to stop before replacing its missing credential.');
    }
    const { execution: current } = await this.sessionSettingsExecution(accountId, managerId, cli, sessionId);
    return this.restart(accountId, userId, managerId, cli, sessionId, {
      credential_id: await this.boundCredentialId(accountId, managerId, cli), expected_revision: this.executionRevision(current),
    });
  }

  /**
   * Unless the session has an explicit login choice, restart takes the owner's
   * current CLI login. Session menu choices persist across ordinary restarts.
   *
   * Changing account defaults never touches a running session on its own, but the
   * operator who switches the Host credential (typically because the old one hit a
   * usage limit) and presses Restart means "come back on that login" — keeping the
   * pinned one made Restart reopen the exhausted account forever (2026-10-07, Ralf
   * codex). Only authentication changes; ownership, model/mode choices and backend
   * stay pinned, and the transcript follows because every credential home links the
   * CLI history directory to the operator home.
   */
  private async rebindCredentialForRestart(
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    execution: { account_id: string; credential_id: string | null; credential_override?: boolean; runtime_profile: CliRuntimeProfile | null },
  ): Promise<string | null> {
    if (execution.credential_override) return execution.credential_id;
    const credentialId = await this.boundCredentialId(execution.account_id, managerId, cli);
    if (credentialId === execution.credential_id) return credentialId;
    if (execution.runtime_profile?.credential_ref && execution.runtime_profile.credential_ref !== credentialId) {
      throw new AgentSessionError(409, 'backend_credential_mismatch', 'This session\'s backend requires its original credential. Select that credential in CLI settings, or create a new session with a matching credential and backend.');
    }
    const repo = this.dataSource.getRepository(AgentSessionExecution);
    // Compare the old binding so simultaneous restarts cannot overwrite another choice.
    const updated = await repo.update(
      { manager_id: managerId, cli, session_id: sessionId, credential_id: execution.credential_id ?? IsNull() },
      { credential_id: credentialId },
    );
    if (updated.affected !== 1) {
      const current = await repo.findOne({ where: { manager_id: managerId, cli, session_id: sessionId } });
      if ((current?.credential_id ?? null) !== credentialId) {
        throw new AgentSessionError(409, 'credential_binding_changed', 'The session login changed. Reload the session before trying again.');
      }
      return credentialId;
    }
    const label = (id: string | null) => (id ? id.slice(0, 8) : 'operator-login');
    this.logService.info('AgentSession', `credential rebind on restart ${managerId.slice(0, 8)}/${cli}/${sessionId.slice(0, 8)}: ${label(execution.credential_id)} → ${label(credentialId)} by ${userId.slice(0, 8)}`);
    return credentialId;
  }

  /**
   * 매니저 → 서버: 이 계정·호스트의 CLI 기본값, 세션 실행 설정 또는 새 세션을 여는 동안의 로그인만 제공한다.
   * (managed-agent 의 `/api/agent-manager/managed-agents/:id/credential` 와 같은 복호화·503 규약.)
   */
  async getSessionCredential(managerId: string, credentialId: string, accountId: string): Promise<{ credential_id: string; provider: string; fields: Record<string, string> }> {
    if (!accountId) throw new AgentSessionError(400, 'account_required');
    await this.requireManagerAgent(accountId, managerId);
    const binding = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, credential_id: credentialId } });
    const execution = binding ? null : await this.dataSource.getRepository(AgentSessionExecution).findOne({
      where: { account_id: accountId, manager_id: managerId, credential_id: credentialId },
    });
    const opening = !binding && !execution && Array.from(this.pending.values()).some(request =>
      request.manager_id === managerId && request.account_id === accountId && request.openingCredential === credentialId);
    if (!binding && !execution && !opening) throw new AgentSessionError(403, 'credential_not_bound', 'This credential is not assigned to this Runtime Host.');
    const cred = await this.credentials.findOne({ where: { id: credentialId } });
    if (!cred) throw new AgentSessionError(404, 'credential_not_found');
    if (cred.account_id !== null && cred.account_id !== accountId) throw new AgentSessionError(403, 'credential_not_bound');
    const ciphertext = cred.encrypted_data || '';
    const plaintext = ciphertext ? decrypt(ciphertext) : '';
    if (ciphertext.startsWith('enc:') && !plaintext) {
      this.logService.error('AgentSession', `Credential decrypt failed for cred=${cred.id.slice(0, 8)} (provider=${cred.provider}) — encryption key changed? Re-save it in Settings → Credentials.`);
      throw new AgentSessionError(503, 'credential_decrypt_failed', 'Server failed to decrypt the stored credential. Re-edit it in Settings → Credentials to re-encrypt it.');
    }
    let fields: Record<string, string> = {};
    if (plaintext) {
      try {
        const decoded = JSON.parse(plaintext);
        if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
          for (const [k, v] of Object.entries(decoded)) if (typeof v === 'string') fields[k] = v;
        }
      } catch {
        fields = {};
      }
    }
    // 줄바꿈이 섞인 채 저장된 토큰(정규화 이전에 만든 row)도 여기서 고쳐 보낸다 — 매니저도 같은 규칙을 다시 적용한다.
    return { credential_id: cred.id, provider: cred.provider, fields: normalizeCredentialFields(fields) };
  }

  // ─── Reverse RPC ────────────────────────────────────────────────────────

  private rpc<T>(
    managerId: string,
    cli: string,
    op: keyof typeof RPC_TIMEOUT_MS,
    args: Partial<AgentSessionRequestPayload> & Pick<AgentSessionRequestPayload, 'account_id'>,
    driverUserId: string,
  ): Promise<T> {
    if (this.pending.size >= MAX_PENDING) {
      throw new AgentSessionError(503, 'too_many_requests', 'Too many in-flight session requests; try again shortly.');
    }
    const requestId = randomUUID();
    const timeoutMs = RPC_TIMEOUT_MS[op];
    const promise = new Promise<RpcResponseBody>((resolve) => {
      const timer = this.armRpcTimer(requestId, op, managerId, cli, timeoutMs);
      const openingCredential = op === 'open' && !args.session_id ? args.credential_id || undefined : undefined;
      this.pending.set(requestId, { manager_id: managerId, account_id: args.account_id, openingCredential, op, created_at: Date.now(), resolve, timer });
    });
    const request = { manager_id: managerId, cli, op, request_id: requestId, driver_user_id: driverUserId, ...args };
    // 스트림이 없는 매니저에게 보낸 이벤트는 사라진다 — 붙으면 다시 보내도록 표시해 둔다(onManagerReachable).
    if (REDELIVERABLE_OPS.has(op) && !this.connectivity.isReachable(managerId)) {
      const entry = this.pending.get(requestId);
      if (entry) entry.redeliver = request;
    }
    this.emitRequest(request);
    return promise.then((body) => {
      if (!body.ok) {
        const status = RPC_ERROR_STATUS[body.code ?? ''] ?? HOST_RPC_FAILED_STATUS;
        throw new AgentSessionError(status, body.code || 'manager_error', body.error || 'Runtime Host reported an error.');
      }
      return body.result as T;
    });
  }

  private armRpcTimer(requestId: string, op: string, managerId: string, cli: string, timeoutMs: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const entry = this.pending.get(requestId);
      if (!entry || !this.pending.delete(requestId)) return;
      this.logService.warn('AgentSession', `rpc ${op} timed out (manager=${managerId.slice(0, 8)} cli=${cli})`);
      entry.resolve({ ok: false, error: 'The Runtime Host did not respond in time.', code: 'timeout' });
    }, timeoutMs);
    timer.unref?.();
    return timer;
  }

  /** 매니저 → 서버. request_id 소유 매니저만 풀 수 있다. */
  resolveRpc(requestId: string, managerId: string, body: RpcResponseBody, hostKeyAccount?: string, fullHostKey = false): { ok: boolean; reason?: string } {
    const entry = this.pending.get(requestId);
    if (!entry) return { ok: false, reason: 'Unknown or expired request_id' };
    if (entry.manager_id !== managerId) return { ok: false, reason: 'request_id belongs to a different Runtime Host' };
    if (entry.op === 'web_preview' && (!hostKeyAccount || entry.account_id !== hostKeyAccount)) {
      return { ok: false, reason: 'Preview replies require the owning Runtime Host key' };
    }
    if ((entry.op === 'session_cleanup' || entry.op === 'workspace_list' || entry.op === 'workspace_upload' || entry.op === 'report_media') && (!fullHostKey || entry.account_id !== hostKeyAccount)) {
      return { ok: false, reason: 'Workspace replies require the owning Runtime Host key' };
    }
    // Repository paths, branch and file names of the account's projects, or what its MCP servers answered — only its own Host may answer.
    if ((entry.op === 'project_check' || entry.op === 'mcp_check') && (!hostKeyAccount || entry.account_id !== hostKeyAccount)) {
      return { ok: false, reason: 'Check replies require the owning Runtime Host key' };
    }
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    entry.resolve({ ok: body?.ok === true, result: body?.result, error: body?.error, code: body?.code });
    return { ok: true };
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  // ─── 사용자 읽기 ───────────────────────────────────────────────────────

  async listSessions(accountId: string, userId: string, managerId: string, cli: string, accessibleAccountIds: readonly string[] = [accountId]): Promise<AgentSessionSummary[]> {
    const rec = this.requireHost(accountId, managerId, cli);
    const revisionBefore = this.liveRevision;
    const result = await this.rpc<{ sessions?: unknown }>(managerId, cli, 'list', { account_id: accountId }, userId);
    const list = Array.isArray(result?.sessions) ? result.sessions : [];
    const bindings = await this.dataSource.getRepository(AgentSessionExecution).find({
      where: { manager_id: managerId, cli }, select: ['session_id', 'account_id'],
    });
    const owners = new Map(bindings.map(binding => [binding.session_id, binding.account_id]));
    const allowed = new Set(accessibleAccountIds);
    const out: AgentSessionSummary[] = [];
    for (const raw of list as any[]) {
      const s = this.normalizeSummary(cli, raw);
      if (!s) continue;
      const owner = owners.get(s.session_id);
      if (owner && !allowed.has(owner)) continue;
      // 매니저가 세션마다 실어 보내는 live_status 가 진실이다(프로세스는 거기 있다). 서버
      // 메모리는 그 답에 맞춰 고친다 — 매니저가 "없다" 고 하면 진행 중 상태를 idle 로.
      const reported = typeof raw?.live_status === 'string' && STATUS_SET.has(raw.live_status) ? (raw.live_status as string) : null;
      let state = this.live.get(liveKey(managerId, cli, s.session_id));
      if (!state && reported) {
        state = await this.seedState(rec, managerId, cli, s.session_id, {
          cwd: s.cwd, title: s.title, status: reported, driver_user_id: null,
        }, raw);
      }
      if (state && state.revision <= revisionBefore) {
        this.reconcileWithManager(state, reported, 'list', raw);
      }
      // Listing is an authorized read too. After a server restart a sidebar-only
      // viewer otherwise never receives updates: no detail/open request reclaims the driver.
      if (state && !state.driver_user_id) {
        state.driver_user_id = userId;
        this.touchState(state);
        this.emitUpdate(state, 'listed');
      }
      const status = state?.status ?? reported ?? undefined;
      out.push({ ...s, live_status: status });
    }
    return out;
  }

  /** Focus refresh is a read; it must not claim the driver or reconcile runtime state. */
  async getUsageLimits(accountId: string, userId: string, managerId: string, cli: string, sessionId: string): Promise<{ events: AgentSessionEventRecord[] }> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const result = await this.rpc<{ events?: unknown }>(managerId, cli, 'usage_limits', { account_id: accountId, session_id: sessionId }, userId);
    const events = Array.isArray(result?.events)
      ? result.events.slice(0, 8).filter((event: any) => event?.type === 'usage_limits')
        .map((event: any, i: number) => this.normalizeEvent(event, i)).filter((event): event is AgentSessionEventRecord => !!event)
      : [];
    return { events };
  }

  /**
   * 세션 하나의 요약 + 기록에 남은 실행 설정 + 매니저의 라이브 상태(`info` RPC). 읽기다 — driver 를 잡지 않고
   * 메모리 상태도 고치지 않는다(MCP 가 세션을 고르는 조회가 사람이 보는 세션을 빼앗으면 안 된다).
   */
  async readSessionInfo(accountId: string, userId: string, managerId: string, cli: string, sessionId: string): Promise<{
    session: AgentSessionSummary | null; settings: AgentSessionRecordSettings | null; live: AgentSessionInfoLive | null;
  }> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    let result: { session?: unknown; settings?: unknown; live?: unknown };
    try {
      result = await this.rpc(managerId, cli, 'info', { account_id: accountId, session_id: sessionId }, userId);
    } catch (err: any) {
      // 이 op 을 모르는 구버전 매니저는 `Unknown RPC op` 로 답한다 — 원인을 그대로 말해 준다.
      if (err?.code === 'bad_request') {
        throw new AgentSessionError(501, 'manager_outdated', 'Update the agent manager on this Runtime Host to read session details.');
      }
      throw err;
    }
    const live = result?.live && typeof result.live === 'object' ? (result.live as Record<string, unknown>) : null;
    return {
      session: this.normalizeSummary(cli, result?.session),
      settings: normalizeRecordSettings(result?.settings),
      live: live ? {
        status: typeof live.status === 'string' && STATUS_SET.has(live.status) ? live.status : null,
        current_mode: typeof live.current_mode === 'string' ? live.current_mode.slice(0, 128) : null,
        available_modes: Array.isArray(live.available_modes)
          ? live.available_modes.filter((m: any) => m && typeof m.id === 'string').slice(0, 32)
            .map((m: any) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id }))
          : [],
        config_options: normalizeConfigOptions(live.config_options),
        logins_missing: str(live.logins_missing, 200) || null,
      } : null,
    };
  }

  /**
   * 이 계정 · 호스트 · CLI 의 설정 선택지(이름 포함) — 실행 snapshot 의 `{ config_id: value }` 를 모델 · effort · 모드로
   * 읽을 때 쓴다. 화면의 CLI 설정과 같은 출처(캐시된 ACP 선택지 → 살아 있는 세션 → 호스트 모델 목록) + 실행 옵션.
   */
  async configOptionsFor(accountId: string, managerId: string, cli: string): Promise<AgentSessionConfigOption[]> {
    const row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    const cached = this.parseKnownOptions(row?.known_config_options);
    return [
      ...this.withModelFallback(cached.length ? cached : this.liveConfigOptions(managerId, cli), managerId, cli),
      ...this.launchOptions(managerId, cli),
    ];
  }

  /** 서버 메모리에 있는 같은 id 의 세션들(호스트 · CLI 무관) — MCP 가 세션 id 만으로 주소를 찾을 때. */
  liveSnapshotsById(sessionId: string): AgentSessionLiveSnapshot[] {
    return [...this.live.values()].filter((state) => state.session_id === sessionId).map((state) => this.snapshot(state));
  }

  async getSession(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    before?: string,
  ): Promise<{ session: AgentSessionSummary | null; live: AgentSessionLiveSnapshot; events: AgentSessionEventRecord[]; next_before: string | null }> {
    const rec = this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    if (before !== undefined && (typeof before !== 'string' || before.length > 512 || !before.length)) {
      throw new AgentSessionError(400, 'history_cursor_invalid');
    }
    const revisionBefore = this.liveRevision;
    const readPage = (cursor?: string, bytes = 128 * 1024) => this.rpc<{
      session?: unknown; events?: unknown; live?: unknown; next_before?: unknown;
    }>(managerId, cli, 'history', {
      account_id: accountId, session_id: sessionId, history_page_bytes: bytes,
      ...(cursor ? { history_before: cursor } : {}),
    }, userId);
    const result = await readPage(before);
    const summary = this.normalizeSummary(cli, result?.session);
    let events = Array.isArray(result?.events)
      ? result.events.map((e: any, i: number) => this.normalizeEvent(e, i)).filter((e): e is AgentSessionEventRecord => !!e)
      : [];
    let next = result?.next_before;
    if (cli === 'codex') {
      // A byte boundary can split a legacy call from its confirmation.
      // Only look back for that shape, and advance the cursor past the call
      // only if it really was consumed. A failed lookup keeps the page intact.
      if (typeof next === 'string' && next.length <= 512 && next !== before && next === events[0]?.id && isAcceptedOutput(events[0])) {
        const older = await readPage(next, 16 * 1024).catch(() => null);
        const prior = Array.isArray(older?.events) ? older.events : [];
        const call = this.normalizeEvent(prior.at(-1), 0);
        if (call && call.id !== next && call.id !== before && call.id.length <= 512) {
          const pair = restoreCodexNotices([call, events[0]]);
          if (pair.length === 1) {
            events[0] = pair[0];
            next = (older?.next_before || prior.length > 1) ? call.id : null;
          }
        }
      }
      events = restoreCodexNotices(events);
    }
    // 매니저의 `live` (프로세스가 있으면 status/cwd/title, 없으면 null) 가 진실이다. 매니저가
    // 재시작해 프로세스가 사라졌는데 서버 메모리만 awaiting_permission 으로 남아 있으면
    // 화면은 "Needs your approval" 인데 트랜스크립트에는 권한 카드가 없는 상태가 된다.
    const reportedLive = result?.live && typeof result.live === 'object' ? (result.live as Record<string, unknown>) : null;
    const reportedStatus = typeof reportedLive?.status === 'string' && STATUS_SET.has(reportedLive.status) ? (reportedLive.status as string) : null;
    const state = this.live.get(liveKey(managerId, cli, sessionId)) ?? await this.seedState(rec, managerId, cli, sessionId, {
      cwd: summary?.cwd || (typeof reportedLive?.cwd === 'string' ? reportedLive.cwd : ''),
      title: summary?.title || (typeof reportedLive?.title === 'string' ? reportedLive.title : ''),
      status: reportedStatus ?? 'idle',
      driver_user_id: userId,
    }, reportedLive ?? undefined);
    // 세션을 읽는 것 자체가 driver 를 (다시) 잡는다. driver 는 메모리에만 있으므로 서버가
    // 재시작하면 사라지는데, 그동안 매니저가 계속 보내오는 이벤트는 driver 가 없다는
    // 이유로 조용히 버려진다(서버는 세션을 저장하지 않는다). 진행 중이던 세션은 busy 라
    // prompt 가 409 고 Connect 버튼도 안 나와서 — 쓰기 동작으로만 driver 를 잡던 예전
    // 규칙 아래서는 되찾을 길이 아예 없었다. 그래서 화면은 끝난 작업을 "Working" 인 채로
    // 붙들고 그 뒤 대화가 하나도 흐르지 않았다.
    // A delayed read may describe the previous turn. Capture this before applying
    // metadata, which also advances the revision. A new seed already has reportedStatus.
    const advancedDuringRead = state.revision > revisionBefore;
    state.driver_user_id = userId;
    if (reportedLive) {
      // 살아 있는 프로세스의 모드·config option·slash command 는 매니저만 안다(서버 재시작 뒤 특히).
      this.applyPatch(state, {
        ...(reportedLive.current_mode !== undefined ? { current_mode: reportedLive.current_mode as string | null } : {}),
        ...(Array.isArray(reportedLive.available_modes) ? { available_modes: reportedLive.available_modes as AgentSessionModeOption[] } : {}),
        ...(Array.isArray(reportedLive.config_options) ? { config_options: reportedLive.config_options as AgentSessionConfigOption[] } : {}),
        ...(Array.isArray(reportedLive.available_commands) ? { available_commands: reportedLive.available_commands as AgentSessionCommand[] } : {}),
        ...(reportedLive.auth !== undefined ? { auth: reportedLive.auth as AgentSessionAuth | null } : {}),
        ...(reportedLive.logins_missing !== undefined ? { logins_missing: reportedLive.logins_missing as string | null } : {}),
        ...(typeof reportedLive.resume_supported === 'boolean' ? { resume_supported: reportedLive.resume_supported } : {}),
      });
    }
    if (!advancedDuringRead) this.reconcileWithManager(state, reportedStatus, 'history', reportedLive ?? undefined);
    return { session: summary, live: this.snapshot(state), events,
      next_before: typeof next === 'string' && next.length > 0 && next.length <= 512 && next !== before ? next : null };
  }

  // ─── 사용자 쓰기 ───────────────────────────────────────────────────────

  async requireSessionHost(accountId: string, managerId: string, cli: string, sessionId: string) {
    this.assertSessionId(sessionId);
    await this.requireManagerAgent(accountId, managerId);
    const pinned = await this.dataSource.getRepository(AgentSessionExecution).findOne({
      where: { manager_id: managerId, cli, session_id: sessionId }, select: ['account_id'],
    });
    if (pinned && pinned.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    return this.requireHost(accountId, managerId, cli);
  }

  async webPreviewPorts(accountId: string, managerId: string, cli: string, sessionId: string) {
    return (await this.requireSessionHost(accountId, managerId, cli, sessionId)).web_preview_ports;
  }

  private async workspaceRpc<T>(accountId: string, userId: string, managerId: string, cli: string, sessionId: string,
    op: 'workspace_list' | 'workspace_upload', fields: { directory: string; file_name?: string; file_base64?: string }) {
    await this.requireSessionHost(accountId, managerId, cli, sessionId);
    try {
      return await this.rpc<T>(managerId, cli, op, { account_id: accountId, session_id: sessionId, ...fields }, userId);
    } catch (err) {
      if (err instanceof AgentSessionError && err.code === 'bad_request') {
        if (/unknown.*op/i.test(err.message)) throw new AgentSessionError(501, 'manager_outdated', 'Update the agent manager to use session files.');
        throw new AgentSessionError(400, 'bad_request');
      }
      throw err;
    }
  }

  async listWorkspaceFiles(accountId: string, userId: string, managerId: string, cli: string, sessionId: string, path: unknown) {
    const directory = workspaceDirectory(path);
    type Entry = { name: string; type: 'directory' | 'file' };
    const result = await this.workspaceRpc<{ path: string; entries: Entry[]; truncated: boolean }>(
      accountId, userId, managerId, cli, sessionId, 'workspace_list', { directory });
    if (result?.path !== directory || !Array.isArray(result.entries) || result.entries.length > 1000 ||
        typeof result.truncated !== 'boolean' || !result.entries.every(e => workspaceName(e?.name) && (e.type === 'file' || e.type === 'directory'))) {
      throw new AgentSessionError(HOST_RPC_FAILED_STATUS, 'invalid_workspace_reply');
    }
    return { path: directory, entries: result.entries.map(({ name, type }) => ({ name, type })), truncated: result.truncated };
  }

  async uploadWorkspaceFile(accountId: string, userId: string, managerId: string, cli: string, sessionId: string,
    path: unknown, name: unknown, base64: unknown) {
    const directory = workspaceDirectory(path);
    if (!workspaceName(name)) throw new AgentSessionError(400, 'invalid_path');
    if (typeof base64 !== 'string') throw new AgentSessionError(400, 'bad_request');
    if (base64.length > 4 * Math.ceil(WORKSPACE_FILE_MAX_BYTES / 3)) throw new AgentSessionError(413, 'file_too_large');
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > WORKSPACE_FILE_MAX_BYTES) throw new AgentSessionError(413, 'file_too_large');
    if (bytes.toString('base64') !== base64) throw new AgentSessionError(400, 'bad_request');
    const result = await this.workspaceRpc<{ path: string; size: number }>(accountId, userId, managerId, cli, sessionId,
      'workspace_upload', { directory, file_name: name, file_base64: base64 });
    if (result?.path !== (directory ? directory + '/' + name : name) || result.size !== bytes.length) {
      throw new AgentSessionError(HOST_RPC_FAILED_STATUS, 'invalid_workspace_reply');
    }
    return { path: result.path, size: result.size };
  }

  async readReportMedia(accountId: string, userId: string, managerId: string, cli: string, sessionId: string,
    reportPath: string, asset: string, offset: number, length: number) {
    await this.requireSessionHost(accountId, managerId, cli, sessionId);
    return this.rpc<{ base64: string; mime_type: string; size: number; offset: number; mtime_ms: number }>(
      managerId, cli, 'report_media', {
        account_id: accountId, session_id: sessionId, report_path: reportPath, image_path: asset, offset, length,
      }, userId);
  }

  async readWebPreview(accountId: string, userId: string, managerId: string, cli: string, sessionId: string, target: NonNullable<AgentSessionRequestPayload['web_preview']>) {
    const ports = await this.webPreviewPorts(accountId, managerId, cli, sessionId);
    if (!ports?.includes(target.port)) throw new AgentSessionError(403, 'preview_port_denied');
    return this.rpc<{ status: number; mime_type?: string; base64?: string; location?: string }>(
      managerId, cli, 'web_preview', { account_id: accountId, session_id: sessionId, web_preview: target }, userId,
    );
  }

  /**
   * 세션이 내보낸 이미지 한 장의 바이트.
   *
   * **AWB 는 이 바이트를 저장하지 않는다** — 매니저가 장비에 들고 있고 요청마다 받아 간다
   * (세션 내용을 저장하지 않는다는 이 표면의 원칙 그대로). 그래서 이벤트 payload 는
   * `{image_ref, mime_type, size}` 만 싣고, 상한에 걸려 이미지가 조용히 사라지는 일이 없다.
   */
  async readImage(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    imageRef: string,
    offset = 0,
  ): Promise<{ bytes: Buffer; size: number }> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    if (!/^[A-Za-z0-9-]{1,80}$/.test(imageRef)) throw new AgentSessionError(400, 'image_ref_invalid');
    const result = await this.rpc<{ base64?: string; size?: number; offset?: number }>(managerId, cli, 'image', {
      account_id: accountId, session_id: sessionId, image_ref: imageRef, offset,
    }, userId);
    if (!result?.base64 || typeof result.base64 !== 'string') throw new AgentSessionError(404, 'image_not_found');
    const bytes = Buffer.from(result.base64, 'base64');
    // Legacy managers always return the entire image and omit both fields.
    const size = result.size ?? bytes.length;
    if (!Number.isSafeInteger(size) || size > AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES ||
        (result.offset ?? 0) !== offset || !bytes.length ||
        bytes.length !== Math.min(size - offset, AGENT_SESSION_IMAGE_CHUNK_BYTES)) {
      throw new AgentSessionError(502, 'image_chunk_invalid');
    }
    return { bytes, size };
  }

  /**
   * 에이전트가 답에 **경로로** 적은 미리보기 파일(`![alt](E:/…png)`, `[보고서](./report.html)`) —
   * 매니저가 그 장비에서 읽어 준다(이미지·html·md).
   *
   * Codex 데스크톱 앱은 같은 마크다운을 자기 장비의 파일로 그린다. AWB 화면은 다른 장비라
   * 경로만으로는 아무것도 못 그리므로 매니저에게 바이트를 받는다. 저장하지 않는다.
   * `cwd` 는 상대 경로의 기준(살아 있는 세션이 있으면 매니저가 그쪽 cwd 를 쓴다).
   */
  async readLocalImage(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    imagePath: string,
    cwd: string,
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const path = String(imagePath ?? '').trim();
    if (!path || path.length > 4096) throw new AgentSessionError(400, 'image_path_invalid');
    if (cwd.length > CWD_MAX) throw new AgentSessionError(400, 'cwd_too_long');
    let result: { base64?: string; mime_type?: string };
    try {
      result = await this.rpc(managerId, cli, 'local_image', { account_id: accountId, session_id: sessionId, image_path: path, cwd }, userId);
    } catch (err: any) {
      // 이 op 을 모르는 구버전 매니저는 `Unknown RPC op` 로 답한다 — 원인을 그대로 말해 준다.
      if (err?.code === 'bad_request') {
        throw new AgentSessionError(501, 'manager_outdated', 'Update the agent manager on this Runtime Host to show local images.');
      }
      throw err;
    }
    const base64 = typeof result?.base64 === 'string' ? result.base64 : '';
    if (!base64) throw new AgentSessionError(404, 'image_not_found');
    // 매니저가 읽어 준 미리보기 파일의 mime — 이미지와 텍스트 미리보기(html/md)만 통과시킨다.
    // SVG 는 매니저가 이미 거절하지만, 고의로 변조된 매니저를 상대로도 AWB origin 에서 스크립트가
    // 돌지 않게 여기서 한 번 더 걸러 octet-stream 으로 떨어뜨린다.
    const rawMime = typeof result?.mime_type === 'string' ? result.mime_type : '';
    const mimeType = rawMime === 'text/html' || rawMime === 'text/markdown'
      ? rawMime
      : (/^image\/[a-z0-9.+-]+$/.test(rawMime) && rawMime !== 'image/svg+xml'
        ? rawMime
        : 'application/octet-stream');
    return { bytes: Buffer.from(base64, 'base64'), mimeType };
  }

  /**
   * 에이전트가 답에 **경로로** 적은 영상(`![데모](./out/demo.mp4)`)이나 3D 모델(`![펜 트레이](./pen-tray.step)`)의
   * 한 조각 — 매니저가 그 장비에서 `offset` 부터 읽어 준다(최대 8MiB, 하나에 영상 200MB · 모델 100MB 까지).
   *
   * 파일 하나가 RPC 응답 하나의 상한을 쉽게 넘기므로 화면이 조각을 모은다. 서버는 저장하지 않고 흘려보낸다.
   * 조각마다 파일 크기·mtime 이 함께 와서 화면이 다시 만든 파일과 섞지 않는다.
   */
  async readLocalFile(
    kind: LocalFileKind,
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    filePath: string,
    cwd: string,
    offset: number,
    length?: number,
  ): Promise<{ bytes: Buffer; mimeType: string; size: number; offset: number; mtimeMs: number }> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const path = String(filePath ?? '').trim();
    if (!path || path.length > 4096) throw new AgentSessionError(400, `${kind}_path_invalid`);
    if (cwd.length > CWD_MAX) throw new AgentSessionError(400, 'cwd_too_long');
    if (!Number.isSafeInteger(offset) || offset < 0) throw new AgentSessionError(416, 'bad_range');
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 1)) throw new AgentSessionError(416, 'bad_range');
    const { op, mime, outdated } = LOCAL_FILE_KINDS[kind];
    let result: { base64?: string; mime_type?: string; size?: number; offset?: number; mtime_ms?: number };
    try {
      result = await this.rpc(managerId, cli, op, {
        account_id: accountId, session_id: sessionId, image_path: path, cwd, offset, ...(length === undefined ? {} : { length }),
      }, userId);
    } catch (err: any) {
      // 이 op 을 모르는 구버전 매니저는 `Unknown RPC op` 로 답한다 — 원인을 그대로 말해 준다.
      if (err?.code === 'bad_request') throw new AgentSessionError(501, 'manager_outdated', outdated);
      throw err;
    }
    const bytes = Buffer.from(typeof result?.base64 === 'string' ? result.base64 : '', 'base64');
    const size = Number(result?.size);
    // 화면은 Content-Range 로 조각을 잇는다 — 요청한 자리에서 시작하지 않거나 파일 밖으로 넘치는 답은
    // 이어 붙이면 파일이 깨지므로 흘려보내지 않는다.
    if (!bytes.length || !Number.isSafeInteger(size) || Number(result?.offset) !== offset || offset + bytes.length > size) {
      throw new AgentSessionError(HOST_RPC_FAILED_STATUS, `${kind}_chunk_invalid`, `The Runtime Host returned an unusable ${kind} chunk.`);
    }
    // 그 계열만 그대로 낸다 — 변조된 매니저가 html 같은 mime 을 실어도 AWB origin 에서 문서로 열리지 않게.
    const rawMime = typeof result?.mime_type === 'string' ? result.mime_type : '';
    const mtime = Number(result?.mtime_ms);
    return {
      bytes, mimeType: mime.test(rawMime) ? rawMime : 'application/octet-stream',
      size, offset, mtimeMs: Number.isFinite(mtime) ? Math.floor(mtime) : 0,
    };
  }

  async openSession(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    input: { session_id?: string | null; cwd?: string; title?: string; force?: boolean; config_overrides?: unknown; settings_from?: string | null; credential_id?: unknown; require_logins?: boolean }
      | { new_conversation_from: string; title?: string },
  ): Promise<AgentSessionLiveSnapshot> {
    const rec = this.requireHost(accountId, managerId, cli);
    const sourceId = 'new_conversation_from' in input ? input.new_conversation_from : null;
    const sessionId = 'session_id' in input && input.session_id ? String(input.session_id) : null;
    if (sessionId) this.assertSessionId(sessionId);
    if ('new_conversation_from' in input) this.assertSessionId(input.new_conversation_from);
    const cwd = 'cwd' in input ? String(input.cwd ?? '').trim() : '';
    if (cwd.length > CWD_MAX) throw new AgentSessionError(400, 'cwd_too_long');
    if (!sessionId && !sourceId && !cwd) throw new AgentSessionError(400, 'cwd_required', 'A working directory is required for a new session.');
    const title = String(input.title ?? '').trim().slice(0, TITLE_MAX);
    // "New session" inside a session starts from that session's launch settings (login, backend, model, permission,
    // Git workflow) instead of the Host defaults; config_overrides and credential_id are the changes made in the form.
    const settingsFrom = 'settings_from' in input && input.settings_from ? String(input.settings_from) : null;
    if (settingsFrom) {
      if (sessionId) throw new AgentSessionError(400, 'settings_from_new_session_only');
      this.assertSessionId(settingsFrom);
    }
    const inherited = sourceId ?? settingsFrom;
    const source = inherited ? await this.sessionSettingsExecution(accountId, managerId, cli, inherited) : null;
    // A source never opened in AWB has no launch settings of its own: it gets what any new session gets.
    const rawLogin = 'credential_id' in input ? input.credential_id : undefined;
    if (sessionId && rawLogin !== undefined) throw new AgentSessionError(400, 'credential_id_new_session_only');
    if (rawLogin === null && !settingsFrom) throw new AgentSessionError(400, 'credential_id_requires_settings_from');
    if (rawLogin != null && (typeof rawLogin !== 'string' || !rawLogin.trim())) throw new AgentSessionError(400, 'credential_invalid');
    const login = typeof rawLogin === 'string' ? rawLogin.trim() : rawLogin;
    const execution = source && (source.row || sourceId)
      ? { account_id: accountId, ...source.execution }
      : await this.executionFor(accountId, managerId, cli, sessionId, login);
    if (login !== undefined) {
      execution.credential_id = login;
      execution.credential_override = true;
      await this.assertSessionCredential(accountId, cli, execution);
    }
    if (sourceId && !agentSessionAcceptsPrompt(this.live.get(liveKey(managerId, cli, sourceId))?.status)) {
      throw new AgentSessionError(409, 'session_busy', 'Finish or cancel the current turn before starting a new conversation.');
    }
    if ('config_overrides' in input && input.config_overrides !== undefined) {
      if (sessionId) throw new AgentSessionError(400, 'config_overrides_new_session_only');
      execution.config_defaults = this.mergeConfig(managerId, cli, execution.config_defaults, input.config_overrides);
    }
    // A downgraded manager must not silently ignore saved launch choices.
    this.mergeConfig(managerId, cli, {}, Object.fromEntries(Object.entries(execution.config_defaults)
      .filter(([key]) => key === '__permission_mode' || key === '__git_workflow')));
    accountId = execution.account_id;
    const credentialId = execution.credential_id;
    const configDefaults = execution.config_defaults;
    const runtimeProfile = execution.runtime_profile;
    // `open` RPC 는 최대 2분까지 걸린다. 그 사이 이 세션의 상태는 매니저가 밀어 주는
    // 이벤트 패치로 얼마든지 앞서 나간다(프롬프트가 들어와 busy 가 되는 등). 그래서
    // RPC 가 돌아온 뒤 open 결과의 status 를 **무조건** 쓰면 그보다 최신인 상태를 과거로
    // 되돌린다 — 페이지에 들어오면 idle 세션마다 자동 연결이 걸리므로, 그 창에서 프롬프트를
    // 보낸 세션이 "돌고 있는데 ready" 로 영구히 고착됐다. 비교 근거로 RPC 전 세대를 적어 둔다.
    const revisionBefore = this.liveRevision;
    let result: Record<string, any>;
    try {
      result = await this.rpc<Record<string, any>>(managerId, cli, sourceId ? 'new_conversation' : 'open', {
        account_id: accountId, session_id: sourceId ?? sessionId, cwd, title, credential_id: credentialId,
        config_defaults: configDefaults, runtime_profile: runtimeProfile, force: 'force' in input && input.force === true,
        ...('require_logins' in input && input.require_logins ? { require_logins: true } : {}),
        // 새 대화(new_conversation)는 다른 세션 id 로 열린다 — operator 로 등록된 것은 원래 세션이다.
        ...(sessionId ? { operator_instructions: await this.operatorInstructions(managerId, cli, sessionId) } : {}),
      }, userId);
    } catch (err: any) {
      if (sourceId && err?.code === 'bad_request' && err.message.includes('Unknown RPC op')) {
        throw new AgentSessionError(409, 'manager_update_required', 'Update the Agent Manager on this Runtime Host to start a fresh conversation here.');
      }
      // 실패 사유를 세션 상태에 남긴다.
      //
      // 예전에는 이 오류가 HTTP 응답으로만 돌아갔다. 화면은 그걸 토스트 한 번으로
      // 띄우고 끝냈고, 토스트가 사라지면 "Connect 눌렀는데 실패" 말고는 아무 근거도
      // 남지 않았다 — 매니저는 정확한 사유를 알고 있는데(예: codex 의 `thread …
      // already has an active writer`, 즉 그 세션이 다른 곳에서 열려 있다) 사용자는
      // 그걸 볼 길이 없었다. 상태에 남기면 화면의 기존 "Last error" 줄이 그대로
      // 그것을 계속 보여 준다.
      //
      // 기존 세션을 이어 여는 경우에만 남긴다 — 새 세션은 아직 id 가 없어 붙일 곳이 없다.
      if (sessionId) {
        const failed = await this.seedState(rec, managerId, cli, sessionId, {
          cwd, title, status: 'error', driver_user_id: userId,
        });
        failed.driver_user_id = userId;
        this.applyPatch(failed, {
          status: 'error',
          last_error: String(err?.message || 'Runtime Host could not open this session.'),
          // 코드도 남긴다 — 화면이 "강제로 열기" 를 낼지 이 코드로 정한다. 예전엔 버튼이 그 페이지의
          // Connect 가 실패한 순간에만 켜져서, 세션을 다시 열면 문구만 보이고 버튼은 사라졌다.
          last_error_code: typeof err?.code === 'string' ? err.code : null,
        });
        this.emitUpdate(failed, 'open_failed');
      }
      throw err;
    }
    const openedId = typeof result?.session_id === 'string' ? result.session_id : sessionId;
    if (!openedId || openedId === sourceId || !SESSION_ID_RE.test(openedId)) throw new AgentSessionError(HOST_RPC_FAILED_STATUS, 'manager_error', 'Runtime Host did not return a valid session id.');
    await this.pinExecution(managerId, cli, openedId, execution);
    const state = await this.seedState(rec, managerId, cli, openedId, {
      cwd: typeof result?.cwd === 'string' && result.cwd ? result.cwd : cwd,
      title: typeof result?.title === 'string' ? result.title : title,
      status: typeof result?.status === 'string' ? result.status : 'ready',
      driver_user_id: userId,
    }, result);
    // RPC 중에 상태가 앞서 나갔으면 open 결과의 status 는 **쓰지 않는다**(이미 과거다).
    // 구조 정보(mode·config_options·auth)는 그 세션의 정적 성질이라 그대로 반영한다.
    //
    // 새로 심은 상태는 이미 open 결과를 담고 있다. 이벤트가 먼저 만든 상태는 그 관측을 지킨다.
    const advancedDuringOpen = state.revision > revisionBefore;
    this.applyPatch(state, {
      ...(advancedDuringOpen
        ? {}
        : { status: typeof result?.status === 'string' ? result.status : 'ready',
          state_id: result?.state_id, state_seq: result?.state_seq, turn_id: result?.turn_id }),
      current_mode: result?.current_mode ?? null,
      available_modes: Array.isArray(result?.available_modes) ? result.available_modes : [],
      // 매니저의 open 답에 실린 세션 설정·명령 — 화면이 SSE 패치를 기다리지 않고 바로 셀렉트를 그린다.
      ...(Array.isArray(result?.config_options) ? { config_options: result.config_options } : {}),
      ...(Array.isArray(result?.available_commands) ? { available_commands: result.available_commands } : {}),
      ...(result?.auth !== undefined ? { auth: result.auth } : {}),
      logins_missing: result?.logins_missing ?? null,
      resume_supported: result?.resume_supported === true,
      last_error: null,
    });
    state.driver_user_id = userId;
    // 선택지를 이 계정에 남긴다(best-effort) — 다음에 새 세션 모달이 세션 없이도 고를 수 있게.
    // probe 가 목록을 만드는 호스트에서는 하지 않는다: 이 세션의 선택지는 새 세션의 것이 아닐 수 있다.
    if (!execution.credential_override && !this.hostModels.listsFromProbes(managerId, cli)) {
      await this.persistKnownOptions(accountId, managerId, cli, state.config_options)
        .catch((err) => this.logService.debug('AgentSession', `known config options persist failed: ${err?.message ?? err}`));
    }
    return this.emitUpdate(state, 'opened');
  }

  /**
   * `duringTurn` — 사용자가 화면에서 보낸 프롬프트. 턴이 진행 중이어도 막지 않고 매니저로 보낸다:
   * Claude Code/Codex 데스크탑처럼 매니저가 그 턴에 끼워 넣고(`_session/steering`), 못 하는 CLI 면 매니저가
   * 들고 있다가 턴이 끝나는 즉시 보낸다(docs/agent-sessions.md "턴 중 입력"). 서버가 사용자 대신 보내는
   * 프롬프트(작업 보고·작업 제안)는 끼어들지 않는다 — 진행 중이면 409 를 받고 턴이 끝난 뒤 보낸다.
   * 세션 간 직접 메시지만 duringTurn 을 명시하며, 발신 출처와 승인 권한은 SessionMessagesService 가 처리한다.
   */
  async prompt(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    textInput: unknown,
    imagesInput?: unknown,
    options: SessionPromptOptions = {},
  ): Promise<{ turn_id: string; live: AgentSessionLiveSnapshot }> {
    const rec = this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const text = typeof textInput === 'string' ? textInput : '';
    if (text.length > AGENT_SESSION_PROMPT_MAX_CHARS) throw new AgentSessionError(413, 'text_too_long');
    // Older clients can send the command as a prompt. Claude then writes a new
    // transcript while ACP keeps publishing turns under the original session ID.
    if (cli === 'claude' && /^\/(?:clear|new|reset)(?:\s|$)/i.test(text.trimStart())) {
      throw new AgentSessionError(409, 'new_conversation_required', 'Reload the session page and enter /clear to open a new conversation.');
    }
    // prompt 첨부 이미지 — 미리보기 파이프라인과 같은 집합만 통과시킨다(SVG 제외).
    // 바이트는 저장하지 않고 이 요청에 실어 매니저로 흘려보낸다.
    const images: { base64: string; mime_type: string }[] = [];
    if (imagesInput !== undefined && imagesInput !== null) {
      if (!Array.isArray(imagesInput)) throw new AgentSessionError(400, 'images_invalid');
      if (imagesInput.length > AGENT_SESSION_PROMPT_MAX_IMAGES) throw new AgentSessionError(413, 'too_many_images');
      let total = 0;
      for (const raw of imagesInput) {
        const mime = typeof raw?.mime_type === 'string' ? raw.mime_type.trim().toLowerCase() : '';
        if (!/^image\/(png|jpe?g|gif|webp|bmp|avif)$/.test(mime)) {
          throw new AgentSessionError(415, 'image_not_supported');
        }
        const bytes: Buffer | undefined = Buffer.isBuffer(raw?.bytes) ? raw.bytes : undefined;
        const encoded = typeof raw?.base64 === 'string' ? raw.base64.replace(/\s+/g, '') : '';
        if (!bytes && (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
            encoded.length % 4 === 1 || (encoded.endsWith('=') && encoded.length % 4 !== 0))) {
          throw new AgentSessionError(400, 'image_empty');
        }
        const size = bytes?.length ?? Buffer.byteLength(encoded, 'base64');
        if (!size) throw new AgentSessionError(400, 'image_empty');
        total += size;
        if (total > AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES) throw new AgentSessionError(413, 'image_too_large');
        images.push({ base64: bytes ? bytes.toString('base64') : encoded, mime_type: mime });
      }
    }
    if (!text.trim() && images.length === 0) throw new AgentSessionError(400, 'text_required');
    let state = this.live.get(liveKey(managerId, cli, sessionId));
    if (!state) {
      // 서버가 다시 뜬 뒤에는 그 세션의 소식이 올 때까지 상태를 모른다 — 하트비트가 알린 상태로 시작한다. 한가하다고
      // 치면 도는 턴을 보지 못하고, 서버가 대신 보내는 프롬프트가 그 턴에 끼어든다.
      const reported = this.reportedSession(managerId, cli, sessionId);
      state = await this.seedState(rec, managerId, cli, sessionId, { cwd: '', title: '', status: reported?.status ?? 'idle', driver_user_id: userId }, reported ?? undefined);
    }
    const execution = await this.executionFor(accountId, managerId, cli, sessionId);
    accountId = execution.account_id;
    if (options.userPrompt && execution.session_check_paused) {
      await this.setSessionCheckPaused(accountId, managerId, cli, sessionId, false);
    }
    // 상태를 보기 전에 읽는다 — 아래 판정부터 요청을 내보낼 때까지는 기다림이 없어야 한다(겹친 프롬프트가 둘 다 턴을 열지 않게).
    const operatorInstructions = await this.operatorInstructions(managerId, cli, sessionId);
    const opensTurn = agentSessionAcceptsPrompt(state.status);
    if (!opensTurn && !options.duringTurn) {
      throw new AgentSessionError(409, 'session_busy', 'A turn is already in progress. Cancel it or wait for it to finish.');
    }
    const turnId = options.turnId ?? (options.hostCheck ? HOST_CHECK_TURN_PREFIX + randomUUID() : randomUUID());
    options.beforeDispatch?.(turnId);
    state.messageChainDepth = options.messageChainDepth ?? 0;
    state.driver_user_id = userId;
    // 턴 중 입력은 새 턴을 열지 않는다 — 진행 중 상태(권한 대기 포함)는 매니저가 계속 알린다.
    if (opensTurn) {
      state.currentTurnId = turnId;
      state.pendingTurnId = turnId;
      state.pendingTurnSince = Date.now();
      state.status = state.status === 'idle' || state.status === 'closed' || state.status === 'error' ? 'starting' : 'busy';
      state.last_error = null;
      state.last_error_code = null;
    }
    this.touchState(state);
    // The manager restores native titles and names new sessions. A missing server
    // snapshot after reconnect must not rename an existing session from this prompt.
    const live = this.emitUpdate(state, 'prompt');
    this.emitRequest({
      manager_id: managerId,
      account_id: accountId,
      cli,
      op: 'prompt',
      session_id: sessionId,
      cwd: state.cwd,
      title: state.title,
      turn_id: turnId,
      text,
      ...(images.length ? { images } : {}),
      credential_id: execution.credential_id,
      // prompt 도 세션을 (재)열 수 있는 경로다 — 기억된 설정과 backend 를 같이 보낸다.
      config_defaults: execution.config_defaults,
      runtime_profile: execution.runtime_profile,
      operator_instructions: operatorInstructions,
      ...(options.requireLogins ? { require_logins: true } : {}),
      driver_user_id: userId,
    });
    return { turn_id: turnId, live };
  }

  /**
   * 서버가 사용자 대신 보내는 프롬프트 — operator 에게 가는 작업 보고(docs/voice-operator.md "작업 보고").
   * 화면이 보낸 프롬프트는 화면이 자기 전사에 그려 두지만 이것은 화면을 거치지 않으므로, driver 의 라이브
   * 전사에 프롬프트 행을 같이 흘려 보낸다(매니저는 라이브 프롬프트를 되돌려 보내지 않는다 — 기록에는 남는다).
   */
  async promptOnBehalf(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    text: string,
    options: SessionPromptOptions = {},
  ): Promise<{ turn_id: string; live: AgentSessionLiveSnapshot }> {
    const result = await this.prompt(accountId, userId, managerId, cli, sessionId, text, undefined, options);
    const createdAt = new Date().toISOString();
    activityEvents.emit('agent_session_event', {
      manager_id: managerId,
      cli,
      session_id: sessionId,
      driver_user_id: userId,
      event: { id: `server-prompt:${result.turn_id}`, seq: 0, turn_id: result.turn_id, type: 'user_prompt', payload: { text }, created_at: createdAt },
      timestamp: createdAt,
    });
    return result;
  }

  async decidePermission(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    requestIdInput: unknown,
    optionIdInput: unknown,
  ): Promise<AgentSessionLiveSnapshot> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const requestId = typeof requestIdInput === 'string' ? requestIdInput.trim() : '';
    if (!requestId) throw new AgentSessionError(400, 'request_id_required');
    const optionId = typeof optionIdInput === 'string' && optionIdInput.trim() ? optionIdInput.trim() : null;
    const state = this.live.get(liveKey(managerId, cli, sessionId));
    if (!state) throw new AgentSessionError(409, 'session_not_live', 'This session has no live process on the Runtime Host.');
    this.awaiting.get(liveKey(managerId, cli, sessionId))?.delete(requestId);
    state.driver_user_id = userId;
    if (state.status === 'awaiting_permission') state.status = 'busy';
    this.touchState(state);
    const live = this.emitUpdate(state, 'permission');
    this.emitRequest({
      manager_id: managerId, account_id: accountId, cli, op: 'permission', session_id: sessionId,
      permission_request_id: requestId, option_id: optionId, driver_user_id: userId,
    });
    return live;
  }

  /**
   * 에이전트의 질문/폼(ACP elicitation)에 답한다. permission 과 같은 fire-and-forget op —
   * 매니저가 어댑터의 `elicitation/create` 요청을 이 답으로 푼다.
   */
  async answerElicitation(
    accountId: string,
    userId: string,
    managerId: string,
    cli: string,
    sessionId: string,
    elicitationIdInput: unknown,
    actionInput: unknown,
    contentInput: unknown,
  ): Promise<AgentSessionLiveSnapshot> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const elicitationId = typeof elicitationIdInput === 'string' ? elicitationIdInput.trim() : '';
    if (!elicitationId) throw new AgentSessionError(400, 'elicitation_id_required');
    const action = typeof actionInput === 'string' ? actionInput : '';
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') throw new AgentSessionError(400, 'elicitation_action_invalid', "action must be 'accept', 'decline' or 'cancel'");
    let content: Record<string, unknown> | null = null;
    if (action === 'accept') {
      if (contentInput !== undefined && contentInput !== null) {
        if (typeof contentInput !== 'object' || Array.isArray(contentInput)) throw new AgentSessionError(400, 'elicitation_content_invalid', 'content must be an object matching the requested schema');
        if (JSON.stringify(contentInput).length > ELICITATION_CONTENT_MAX_CHARS) throw new AgentSessionError(413, 'elicitation_content_too_large');
        content = contentInput as Record<string, unknown>;
      } else {
        content = {};
      }
    }
    const state = this.live.get(liveKey(managerId, cli, sessionId));
    if (!state) throw new AgentSessionError(409, 'session_not_live', 'This session has no live process on the Runtime Host.');
    this.awaiting.get(liveKey(managerId, cli, sessionId))?.delete(elicitationId);
    state.driver_user_id = userId;
    if (state.status === 'awaiting_input') state.status = 'busy';
    this.touchState(state);
    const live = this.emitUpdate(state, 'elicitation');
    this.emitRequest({
      manager_id: managerId, account_id: accountId, cli, op: 'elicitation', session_id: sessionId,
      elicitation_id: elicitationId, elicitation_action: action, elicitation_content: content, driver_user_id: userId,
    });
    return live;
  }

  /**
   * ACP session config option(모델·reasoning 등)을 바꾼다 — 매니저가 `session/set_config_option` 을 부르고 전체 목록을 다시 보낸다.
   * 화면에서 고른 값은 이 Host×CLI 의 다음 새 세션 기본값으로도 기억한다. 에이전트가 MCP 로 바꾼 값은 그 세션에만 둔다
   * (`rememberDefault: false`) — 사람이 고른 기본값을 에이전트가 몰래 바꾸지 않는다.
   */
  async setConfigOption(accountId: string, userId: string, managerId: string, cli: string, sessionId: string, configIdInput: unknown, valueInput: unknown,
    opts: { rememberDefault?: boolean; checkedForModel?: boolean } = {}): Promise<AgentSessionLiveSnapshot> {
    const rec = this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const configId = typeof configIdInput === 'string' ? configIdInput.trim() : '';
    if (!configId || configId.length > CONFIG_ID_MAX) throw new AgentSessionError(400, 'config_id_required');
    if (typeof valueInput !== 'string' && typeof valueInput !== 'boolean') throw new AgentSessionError(400, 'config_value_invalid', 'value must be a string (select) or boolean');
    if (typeof valueInput === 'string' && valueInput.length > 256) throw new AgentSessionError(400, 'config_value_invalid');
    const known = this.live.get(liveKey(managerId, cli, sessionId));
    // checkedForModel: 같은 요청에서 모델을 바꾼 effort — 살아 있는 선택지는 아직 이전 모델의 것이라, 호출자가 새 모델의
    // 목록(effort catalog)으로 이미 확인했다.
    const option = opts.checkedForModel ? undefined : known?.config_options.find((o) => o.config_id === configId);
    if (option && option.type === 'select' && typeof valueInput === 'string' && option.options.length && !option.options.some((o) => o.value === valueInput)) {
      throw new AgentSessionError(400, 'config_value_invalid', `"${valueInput}" is not one of the offered values for ${option.name}.`);
    }
    const execution = await this.executionFor(accountId, managerId, cli, sessionId);
    accountId = execution.account_id;
    const state = await this.settingsTarget(rec, managerId, cli, sessionId, userId);
    // 고른 값을 기억한다 — 어댑터는 프로세스가 회수되면 기본값으로 돌아간다.
    const changesMode = state.config_options.some((o) => o.config_id === configId && o.category === 'mode');
    if (opts.rememberDefault !== false) await this.rememberDefault(accountId, managerId, cli, configId, valueInput, userId, changesMode);
    await this.rememberExecutionOption(managerId, cli, sessionId, configId, valueInput, changesMode);
    if (changesMode) delete execution.config_defaults.__permission_mode;
    execution.config_defaults[configId] = valueInput;
    this.emitRequest({
      manager_id: managerId, account_id: accountId, cli, op: 'set_config_option', session_id: sessionId, config_id: configId, config_value: valueInput,
      cwd: state.cwd, title: state.title, credential_id: execution.credential_id,
      config_defaults: execution.config_defaults,
      runtime_profile: execution.runtime_profile,
      operator_instructions: await this.operatorInstructions(managerId, cli, sessionId),
      driver_user_id: userId,
    });
    return this.snapshot(state);
  }

  /**
   * MCP `update_session_settings` · `open_session` 의 모델 · effort — 사람 말("Fable 5.2", "max")을 그 세션의 선택지
   * (category `model` · `thought_level`)와 값으로 바꿔 화면과 같은 `setConfigOption` 경로로 보낸다. 그 세션에만 적용한다.
   * 권한 모드(category `mode`)는 받지 않는다 — 사람만 바꾼다. 모델을 먼저 바꾼다(모델마다 effort 선택지가 다르다).
   */
  async setSessionSettings(accountId: string, userId: string, managerId: string, cli: string, sessionId: string,
    input: { model?: string | null; effort?: string | null }): Promise<{ applied: SessionSettingChange[]; session: AgentSessionLiveSnapshot }> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const wanted = (['model', 'effort'] as const)
      .map((setting) => ({ setting, raw: typeof input[setting] === 'string' ? input[setting]!.trim() : '' }))
      .filter((w) => w.raw);
    if (!wanted.length) throw new AgentSessionError(400, 'setting_required', 'Give a model, effort, or credential.');
    // Every value is checked before any is applied — a refused effort must not leave the model half-changed.
    const live = this.live.get(liveKey(managerId, cli, sessionId));
    const options = live?.config_options.length ? live.config_options : (await this.getCliSettings(accountId, managerId, cli)).known_config_options;
    const planned: Array<SessionSettingChange & { checkedForModel: boolean }> = [];
    for (const { setting, raw } of wanted) {
      let choices = options;
      let checkedForModel = false;
      if (setting === 'effort') {
        const modelChange = planned.find((a) => a.setting === 'model');
        const forModel = await this.effortChoicesForSession(accountId, managerId, cli, sessionId, options, modelChange?.value ?? null, !!live?.config_options.length);
        if (forModel) {
          choices = [...options.filter((o) => o.category !== 'thought_level'), forModel.option];
          checkedForModel = !!modelChange;
        }
      }
      planned.push({ setting, ...resolveSessionSetting(choices, setting, raw), checkedForModel });
    }
    const applied: SessionSettingChange[] = [];
    let session: AgentSessionLiveSnapshot | null = null;
    for (const { checkedForModel, ...change } of planned) {
      session = await this.setConfigOption(accountId, userId, managerId, cli, sessionId, change.config_id, change.value, { rememberDefault: false, checkedForModel });
      applied.push(change);
    }
    return { applied, session: session! };
  }

  /**
   * 앞으로 열 세션의 모델 · effort 를 지금 확인해 선택지의 값으로 바꾼다 — 사람이 없을 때 여는 세션이 그제야 거절되지 않게.
   * 선택지를 아직 모르는 호스트 · CLI 면 적은 그대로 둔다(세션을 열 때 확인된다).
   */
  async newSessionSettings(accountId: string, managerId: string, cli: string, input: { model?: string | null; effort?: string | null }): Promise<{ model: string; effort: string }> {
    const settings = { model: input.model?.trim() ?? '', effort: input.effort?.trim() ?? '' };
    if (!settings.model && !settings.effort) return settings;
    const { known_config_options: options } = await this.getCliSettings(accountId, managerId, cli);
    const offered = (choices: AgentSessionConfigOption[], setting: 'model' | 'effort') =>
      choices.some((o) => o.category === SESSION_SETTING_CATEGORY[setting] && o.type === 'select');
    if (settings.model && offered(options, 'model')) settings.model = resolveSessionSetting(options, 'model', settings.model).value;
    if (settings.effort) {
      const forModel = await this.effortChoicesForSession(accountId, managerId, cli, '', options, settings.model || null, false);
      const choices = forModel ? [forModel.option] : options;
      if (offered(choices, 'effort')) settings.effort = resolveSessionSetting(choices, 'effort', settings.effort).value;
    }
    return settings;
  }

  /**
   * 이 세션이 effort 를 바꿀 때의 선택지 — 세션이 그때 쓰는 모델의 것이다(모델마다 다르다). 같은 요청이 모델을 바꿨으면 그
   * 모델, 살아 있는 세션이면 null(그 세션의 선택지가 정확하다), 아니면 이 세션이 고정해 둔 모델 → 새 세션 기본 모델.
   * 목록은 effort 피커와 같은 출처(HostModelsService.effortsFor)다. 그 출처가 그 모델을 모르면 null — 예전처럼 세션·저장된
   * 선택지로 확인한다. 모델이 effort 를 받지 않으면 그렇다고 거절한다.
   */
  private async effortChoicesForSession(accountId: string, managerId: string, cli: string, sessionId: string,
    options: AgentSessionConfigOption[], changedModel: string | null, live: boolean): Promise<{ option: AgentSessionConfigOption } | null> {
    if (!changedModel && live) return null;
    const catalog = this.hostModels.effortsFor(managerId, cli);
    if (!catalog) return null;
    let model = changedModel;
    if (!model) {
      const modelOption = options.find((o) => o.category === 'model');
      const binding = await this.dataSource.getRepository(AgentSessionExecution).findOne({ where: { manager_id: managerId, cli, session_id: sessionId } });
      const defaults = binding && binding.account_id === accountId
        ? this.parseDefaults(binding.config_defaults)
        : await this.configDefaultsFor(accountId, managerId, cli) || {};
      const pinned = modelOption ? defaults[modelOption.config_id] : undefined;
      model = typeof pinned === 'string' && pinned ? pinned : null;
    }
    const name = options.find((o) => o.category === 'thought_level')?.name;
    const option = effortOptionFor(catalog, model, name);
    if (!option) return null;
    if (!option.options.length) {
      throw new AgentSessionError(409, 'setting_unsupported', `${model ? `Model "${model}"` : 'This session\'s model'} offers no effort choice.`);
    }
    return { option };
  }

  async cancel(accountId: string, userId: string, managerId: string, cli: string, sessionId: string): Promise<AgentSessionLiveSnapshot> {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const state = this.live.get(liveKey(managerId, cli, sessionId));
    if (!state) throw new AgentSessionError(409, 'session_not_live');
    await this.setSessionCheckPaused(accountId, managerId, cli, sessionId, true);
    this.emitRequest({ manager_id: managerId, account_id: accountId, cli, op: 'cancel', session_id: sessionId, driver_user_id: userId });
    return this.snapshot(state);
  }

  async setMode(accountId: string, userId: string, managerId: string, cli: string, sessionId: string, modeIdInput: unknown): Promise<AgentSessionLiveSnapshot> {
    const rec = this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const modeId = typeof modeIdInput === 'string' ? modeIdInput.trim() : '';
    if (!modeId) throw new AgentSessionError(400, 'mode_id_required');
    // 살아 있지 않은 세션도 받는다 — 매니저가 먼저 열고(prompt 와 같은 경로) 모드를 적용한다.
    const execution = await this.executionFor(accountId, managerId, cli, sessionId);
    accountId = execution.account_id;
    const state = await this.settingsTarget(rec, managerId, cli, sessionId, userId);
    // 레거시 modes 전용 어댑터를 위해 예약 키로 기억한다(config option 으로 오는 어댑터는 그쪽 id 로 기억된다).
    await this.rememberDefault(accountId, managerId, cli, AGENT_SESSION_MODE_DEFAULT_KEY, modeId, userId, true);
    await this.rememberExecutionOption(managerId, cli, sessionId, AGENT_SESSION_MODE_DEFAULT_KEY, modeId, true);
    delete execution.config_defaults.__permission_mode;
    execution.config_defaults[AGENT_SESSION_MODE_DEFAULT_KEY] = modeId;
    this.emitRequest({
      manager_id: managerId, account_id: accountId, cli, op: 'set_mode', session_id: sessionId, mode_id: modeId,
      cwd: state.cwd, title: state.title, credential_id: execution.credential_id,
      config_defaults: execution.config_defaults,
      runtime_profile: execution.runtime_profile,
      operator_instructions: await this.operatorInstructions(managerId, cli, sessionId),
      driver_user_id: userId,
    });
    return this.snapshot(state);
  }

  /**
   * 설정 변경(set_mode / set_config_option)의 대상 상태.
   *
   * **턴 중에도 바꿀 수 있다.** 어댑터는 진행 중인 턴에도, permission 을 기다리는 중에도
   * `session/set_config_option` · `session/set_mode` 를 받아들인다(codex-acp 1.12 실측). 오히려 그때가
   * 가장 바꾸고 싶은 순간이다 — 계속 묻는 게 번거로워 "Approve for me" 로 옮기는 경우.
   * 프로세스가 없으면 prompt 처럼 `starting` 으로 올려 두고 매니저가 연다(첫 프롬프트 전에도 고를 수 있다).
   */
  private async settingsTarget(rec: InstanceRecord, managerId: string, cli: string, sessionId: string, userId: string): Promise<LiveState> {
    const state = this.live.get(liveKey(managerId, cli, sessionId))
      ?? await this.seedState(rec, managerId, cli, sessionId, { cwd: '', title: '', status: 'idle', driver_user_id: userId });
    state.driver_user_id = userId;
    if (state.status === 'idle' || state.status === 'closed' || state.status === 'error') {
      state.status = 'starting';
      state.last_error = null;
      state.last_error_code = null;
      this.touchState(state);
      this.emitUpdate(state, 'settings');
    }
    return state;
  }

  /**
   * 어댑터가 알려 준 선택지를 이 계정에 남긴다. 세션 목록/모달은 세션이 열리기 **전에** 골라야
   * 하는데 선택지는 어댑터가 살아 있어야 알 수 있기 때문이다. row 가 없으면 만든다 — credential 을 한 번도
   * 묶지 않은 호스트에는 row 자체가 없어서, 예전엔 캐시가 영영 비어 있었고 모달에 아무 선택기도 뜨지 않았다.
   */
  private async persistKnownOptions(accountId: string, managerId: string, cli: string, options: AgentSessionConfigOption[]): Promise<void> {
    if (!options.length) return;
    const serialized = JSON.stringify(options);
    const row = await this.settings.findOne({ where: { account_id: accountId, manager_id: managerId, cli } });
    if (row) {
      if (row.known_config_options === serialized) return;
      row.known_config_options = serialized;
      row.known_config_meta = sessionReportMeta(row.known_config_meta);
      await this.settings.save(row);
      return;
    }
    await this.settings.save(this.settings.create({
      account_id: accountId, manager_id: managerId, cli, credential_id: null,
      default_config: '{}', known_config_options: serialized, known_config_meta: sessionReportMeta(null), updated_by: '',
    }));
  }

  async close(accountId: string, userId: string, managerId: string, cli: string, sessionId: string): Promise<AgentSessionLiveSnapshot> {
    const rec = this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    await this.setSessionCheckPaused(accountId, managerId, cli, sessionId, true);
    const state = this.live.get(liveKey(managerId, cli, sessionId))
      ?? await this.seedState(rec, managerId, cli, sessionId, { cwd: '', title: '', status: 'closed', driver_user_id: userId });
    state.status = 'closed';
    state.driver_user_id = userId;
    this.touchState(state);
    this.awaiting.delete(liveKey(managerId, cli, sessionId));
    this.emitRequest({ manager_id: managerId, account_id: accountId, cli, op: 'close', session_id: sessionId, driver_user_id: userId });
    return this.emitUpdate(state, 'closed');
  }

  /**
   * 세션 프로세스를 죽이고 같은 세션 id 로 다시 연다.
   *
   * `close` 와 달리 다음 프롬프트를 기다리지 않는다 — 운영자가 재시작을 누르는 이유는
   * 보통 "방금 CLI 를 올렸으니 새 바이너리로 다시 띄워라" 이고, 그때 원하는 것은
   * 지금 당장 살아 있는 새 프로세스다. 상태를 `starting` 으로 먼저 옮겨 두면 그 사이에
   * 서버가 대신 보내는 프롬프트가 끼어들지 않는다(agentSessionAcceptsPrompt). 화면의 턴 중 입력은
   * 그대로 매니저로 가고, 매니저가 재시작된 프로세스를 기다렸다가 넣는다.
   *
   * 세션 메뉴에서 인증을 직접 고르지 않았다면 소유 계정의 현재 CLI 설정으로 다시 묶는다.
   * 직접 고른 인증은 일반 재시작에도 유지한다(rebindCredentialForRestart).
   */
  async restart(accountId: string, userId: string, managerId: string, cli: string, sessionId: string, settingsInput?: unknown): Promise<AgentSessionLiveSnapshot> {
    const rec = this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    if (settingsInput !== undefined && (!settingsInput || typeof settingsInput !== 'object' || Array.isArray(settingsInput))) throw new AgentSessionError(400, 'session_settings_invalid');
    const changes = settingsInput && Object.keys(settingsInput).length ? settingsInput as Record<string, unknown> : null;
    const execution = changes ? await this.changeSessionSettingsForRestart(accountId, managerId, cli, sessionId, changes)
      : await this.executionFor(accountId, managerId, cli, sessionId);
    accountId = execution.account_id;
    const credentialId = changes ? execution.credential_id : await this.rebindCredentialForRestart(userId, managerId, cli, sessionId, execution);
    const operatorInstructions = await this.operatorInstructions(managerId, cli, sessionId);
    const state = this.live.get(liveKey(managerId, cli, sessionId))
      ?? await this.seedState(rec, managerId, cli, sessionId, { cwd: '', title: '', status: 'starting', driver_user_id: userId });
    state.status = 'starting';
    state.driver_user_id = userId;
    this.touchState(state);
    // 세션을 **다시 여는** 요청이므로 open/prompt 와 똑같은 개설 컨텍스트를 실어야 한다.
    // 특히 `credential_id` 를 빠뜨리면 운영자 로그인으로 열리고, 그 다음 op 가 바인딩된
    // credential 을 싣고 오는 순간 매니저가 "binding changed" 로 또 다시 연다 — 계정이
    // 바뀌면서 모델 목록도 함께 바뀌어, 방금 고른 모델이 사라지고 설정이 실패한다
    // (실측: restart 직후 Fable 5.1 이 보였다가 고르면 Internal error 로 떨어졌다).
    this.emitRequest({
      manager_id: managerId, account_id: accountId, cli, op: 'restart', session_id: sessionId,
      cwd: state.cwd, title: state.title, credential_id: credentialId,
      config_defaults: execution.config_defaults,
      runtime_profile: execution.runtime_profile,
      operator_instructions: operatorInstructions,
      driver_user_id: userId,
    });
    return this.emitUpdate(state, 'restart');
  }

  /** Use the menu's revision-checked binding change. Await open RPC so that the
   * caller sees adapter failures and subsequent options come from the new login.
   * The manager reopens only when the live process has a different credential. */
  async switchSessionCredential(accountId: string, userId: string, managerId: string, cli: string, sessionId: string, credentialId: string) {
    this.requireHost(accountId, managerId, cli);
    this.assertSessionId(sessionId);
    const { execution } = await this.sessionSettingsExecution(accountId, managerId, cli, sessionId);
    const state = this.live.get(liveKey(managerId, cli, sessionId));
    if (state?.driver_user_id && state.driver_user_id !== userId) throw new AgentSessionError(403, 'session_driver_mismatch');
    if (state?.pendingTurnId || (state && WORKING_STATUSES.has(state.status))) {
      throw new AgentSessionError(409, 'session_busy', 'Finish the current turn before changing the session login.');
    }
    await this.changeSessionSettingsForRestart(accountId, managerId, cli, sessionId, {
      credential_id: credentialId, expected_revision: this.executionRevision(execution),
    });
    return this.openSession(accountId, userId, managerId, cli, { session_id: sessionId, cwd: state?.cwd, title: state?.title });
  }

  // ─── 매니저 쓰기 ───────────────────────────────────────────────────────

  relayEvents(managerId: string, cli: string, sessionId: string, itemsInput: unknown, reported?: ManagerStatePatch | null): { relayed: number; live: AgentSessionLiveSnapshot | null } {
    if (!Array.isArray(itemsInput)) throw new AgentSessionError(400, 'events_required');
    if (itemsInput.length > AGENT_SESSION_EVENT_BATCH_MAX) throw new AgentSessionError(413, 'events_batch_too_large');
    this.assertSessionId(sessionId);
    const key = liveKey(managerId, cli, sessionId);
    const { events, patch } = readClosedTurn(itemsInput
      .map((raw: any, i: number) => this.normalizeEvent(raw, i, true))
      .filter((e): e is AgentSessionEventRecord => !!e), reported);
    let state = this.live.get(key);
    if (!state) {
      // 매니저가 먼저 말을 거는 경우(서버 재시작 뒤) — driver 없이 상태만 둔다. 상태는 배치에서 읽는다:
      // 패치가 있으면 그것, 턴 중에만 나오는 행(text/tool/permission …)이 있으면 busy, 아니면 idle.
      // 예전엔 무조건 busy 로 심어서 설정 변경 system 행 하나에도 "Working" 유령이 남았다.
      state = this.createStateFromManager(managerId, cli, sessionId, { cwd: '', title: '', status: inferStatusFromBatch(events, patch), driver_user_id: null });
    }
    const accepted = patch ? this.applyPatch(state, patch) : true;
    if (accepted) this.trackPending(key, events);
    // driver 가 없어도(서버 재시작 뒤 아무도 그 세션을 다시 열지 않았다) 서버 안에서는 흘려보낸다 — 작업 보고
    // (voice-announcer)가 듣는다. 사용자 SSE 는 event-registry 가 driver 에게만 보내므로 driver 가 없으면 아무에게도
    // 가지 않는다. 예전에는 여기서 막혀서, 배포 직후의 세션 소식이 operator 에게 보고되지 않았다(2026-10-04 실측).
    for (const event of events) {
      if (accepted && event.type === 'turn' && event.payload?.phase === 'started') {
        state.currentTurnId = event.turn_id;
        if (state.pendingTurnId === event.turn_id) state.pendingTurnId = undefined;
      }
      if (accepted && event.type === 'turn' && event.payload?.phase === 'finished' && state.currentTurnId === event.turn_id) {
        state.currentTurnId = undefined;
      }
      activityEvents.emit('agent_session_event', {
        manager_id: managerId,
        cli,
        session_id: sessionId,
        driver_user_id: state.driver_user_id,
        event,
        timestamp: event.created_at,
      });
    }
    let live: AgentSessionLiveSnapshot | null = null;
    if (patch && Object.keys(patch).length) {
      live = accepted ? this.emitUpdate(state, patch.reason || 'manager_patch', patch.turn_id) : this.snapshot(state);
    } else {
      this.touchState(state);
    }
    return { relayed: events.length, live };
  }

  // ─── 미결 요청(권한·질문) ───────────────────────────────────────────────

  private trackPending(key: string, events: AgentSessionEventRecord[]): void {
    for (const ev of events) {
      const p: any = ev.payload || {};
      const forSession = () => {
        let map = this.awaiting.get(key);
        if (!map) {
          map = new Map();
          this.awaiting.set(key, map);
        }
        return map;
      };
      if (ev.type === 'permission_request' && typeof p.request_id === 'string' && p.request_id) {
        forSession().set(p.request_id, {
          kind: 'permission',
          id: p.request_id,
          turn_id: ev.turn_id,
          title: typeof p.title === 'string' ? p.title : '',
          description: typeof p.description === 'string' ? p.description : '',
          options: Array.isArray(p.options)
            ? p.options
              .filter((o: any) => o && typeof o.option_id === 'string')
              .map((o: any) => ({ option_id: o.option_id, name: typeof o.name === 'string' ? o.name : o.option_id, kind: typeof o.kind === 'string' ? o.kind : '' }))
            : [],
          schema: null,
          created_at: ev.created_at,
        });
      } else if (ev.type === 'elicitation_request' && p.mode !== 'url' && typeof p.elicitation_id === 'string' && p.elicitation_id) {
        forSession().set(p.elicitation_id, {
          kind: 'question',
          id: p.elicitation_id,
          turn_id: ev.turn_id,
          title: typeof p.message === 'string' ? p.message : '',
          description: '',
          options: [],
          schema: p.schema && typeof p.schema === 'object' ? p.schema : null,
          ...(p.async === true ? { async: true } : {}),
          created_at: ev.created_at,
        });
      } else if (ev.type === 'permission_decision' && typeof p.request_id === 'string') {
        this.awaiting.get(key)?.delete(p.request_id);
      } else if (ev.type === 'elicitation_decision' && typeof p.elicitation_id === 'string') {
        this.awaiting.get(key)?.delete(p.elicitation_id);
      } else if (ev.type === 'turn' && p.phase === 'finished') {
        const pending = this.awaiting.get(key);
        if (pending) for (const [id, request] of pending) {
          if (!request.async) pending.delete(id);
        }
      }
    }
    if (this.awaiting.get(key)?.size === 0) this.awaiting.delete(key);
  }

  /** 이 세션이 사용자의 답을 기다리는 요청들. */
  pendingInteractions(managerId: string, cli: string, sessionId: string): PendingSessionInteraction[] {
    return [...(this.awaiting.get(liveKey(managerId, cli, sessionId))?.values() ?? [])];
  }

  /** driver 가 이 사용자인 세션들의 미결 요청 — operator 가 "지금 무엇을 기다리나" 를 볼 때. */
  pendingForDriver(userId: string): Array<{ session: AgentSessionLiveSnapshot; interactions: PendingSessionInteraction[] }> {
    const out: Array<{ session: AgentSessionLiveSnapshot; interactions: PendingSessionInteraction[] }> = [];
    for (const [key, map] of this.awaiting) {
      const state = this.live.get(key);
      if (!state || state.driver_user_id !== userId || !map.size) continue;
      out.push({ session: this.snapshot(state), interactions: [...map.values()] });
    }
    return out;
  }

  /**
   * Ask one Host what is left unfinished in its project repositories (docs/project-check.md). The manager only
   * reads; `folders` are the project folders registered for that Host. Throws `host_offline` when the Host is
   * not connected and `project_check_unsupported` when its Agent Manager predates the check.
   */
  async projectCheck(
    accountId: string,
    userId: string,
    managerId: string,
    input: { folders: Array<{ path: string; project_id?: string; project?: string }>; remote?: boolean },
  ): Promise<any> {
    const rec = this.managerRecords().find((r) => r.agent_id === managerId);
    if (!rec || !this.connectivity.isReachable(managerId)) throw new AgentSessionError(404, 'host_offline', 'This Runtime Host is not connected right now.');
    if (!accountId || rec.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    // The request rides the session channel, which is addressed per CLI; the check itself is not tied to one.
    const cli = this.hostClis(rec)[0] || 'claude';
    try {
      return await this.rpc<any>(managerId, cli, 'project_check', {
        account_id: accountId,
        project_check: { folders: input.folders, remote: input.remote !== false },
      }, userId);
    } catch (err) {
      // An older manager answers every op it does not know with `bad_request`.
      if (err instanceof AgentSessionError && err.code === 'bad_request' && /unknown rpc op/i.test(err.message)) {
        throw new AgentSessionError(409, 'project_check_unsupported', 'This Runtime Host runs an Agent Manager without project check — update it.');
      }
      throw err;
    }
  }

  /**
   * One Host connects to the account's MCP servers itself, as a session there would (docs/session-mcp-servers.md).
   * Only their ids travel: the manager fetches the definitions with the account's other logins.
   */
  async checkMcpServers(accountId: string, userId: string, managerId: string, serverIds: string[]): Promise<unknown> {
    const rec = this.managerRecords().find((r) => r.agent_id === managerId);
    if (!rec || !this.connectivity.isReachable(managerId)) throw new AgentSessionError(404, 'host_offline', 'This Runtime Host is not connected right now.');
    if (!accountId || rec.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    if (!rec.manager_capabilities?.includes(MANAGER_CAPABILITY_ACCOUNT_MCP)) throw new AgentSessionError(409, 'update_manager');
    return this.rpc<unknown>(managerId, this.hostClis(rec)[0] || 'claude', 'mcp_check',
      { account_id: accountId, mcp_check: { server_ids: serverIds } }, userId);
  }

  async sessionCleanup(accountId: string, userId: string, managerId: string,
    command: NonNullable<AgentSessionRequestPayload['session_cleanup']>) {
    const rec = this.managerRecords().find(r => r.agent_id === managerId);
    if (!rec || !this.connectivity.isReachable(managerId)) throw new AgentSessionError(409, 'host_offline');
    if (!accountId || rec.account_id !== accountId) throw new AgentSessionError(403, 'account_access_denied');
    if (!rec.manager_capabilities?.includes('session_cleanup')) throw new AgentSessionError(409, 'update_manager');
    for (const [key, state] of this.live) {
      if (state.manager_id !== managerId) continue;
      const pending = this.awaiting.get(key)?.size;
      if (pending || state.pendingTurnId || WORKING_STATUSES.has(state.status) || state.status === 'ready') {
        command.protected.push({ cli: state.cli, session_id: state.session_id, reason: pending ? 'pending' : 'running' });
      }
    }
    return this.rpc<Record<string, any>>(managerId, this.hostClis(rec)[0] || 'claude', 'session_cleanup',
      { account_id: accountId, session_cleanup: command }, userId);
  }

  /** Live sessions on one Host that are working right now (a turn running, or waiting on the user inside one). */
  workingSessions(managerId: string): Array<{ cli: string; session_id: string; cwd: string; title: string; status: string }> {
    const out: Array<{ cli: string; session_id: string; cwd: string; title: string; status: string }> = [];
    for (const state of this.live.values()) {
      if (state.manager_id !== managerId || !WORKING_STATUSES.has(state.status)) continue;
      out.push({ cli: state.cli, session_id: state.session_id, cwd: state.cwd, title: state.title, status: state.status });
    }
    return out;
  }

  /** 턴 중인 세션에, 턴은 끝났지만 사용자의 답을 기다리는 질문이 남은 세션을 더한 것 — 아직 끝나지 않은 일이다. */
  sessionsInUse(managerId: string): Array<{ cli: string; session_id: string; cwd: string; title: string }> {
    const out: Array<{ cli: string; session_id: string; cwd: string; title: string }> = this.workingSessions(managerId);
    for (const [key, requests] of this.awaiting) {
      const state = this.live.get(key);
      if (!requests.size || state?.manager_id !== managerId || WORKING_STATUSES.has(state.status)) continue;
      out.push({ cli: state.cli, session_id: state.session_id, cwd: state.cwd, title: state.title });
    }
    return out;
  }

  /**
   * 지금 이 Host 에 보낸 요청이 매니저에게 닿는가. 서버가 다시 뜨면 하트비트(등록)와 전달 연결(SSE)이 **따로** 붙고,
   * 둘 다 있어야 닿는다: 등록만 된 매니저에게 보낸 프롬프트는 그냥 사라지는데, `prompt` 는 답을 기다리지 않으므로 보낸
   * 것으로 보인다. `heldMs` 를 주면 전달 연결이 그만큼 끊기지 않고 이어진 뒤에만 true 다.
   */
  hostReachable(managerId: string, heldMs = 0): boolean {
    const held = this.connectivity.reachableForMs(managerId);
    return held !== null && held >= heldMs && this.managerRecords().some((r) => r.agent_id === managerId);
  }

  /**
   * 매니저가 마지막 하트비트로 알린 이 세션의 상태와 도는 턴 — 살아 있는 프로세스가 없으면 null. 서버가 다시 뜨면
   * `liveSnapshot` 은 그 세션의 소식이 올 때까지 비어 있지만, 하트비트에는 살아 있는 세션이 모두 실려 온다.
   */
  reportedSession(managerId: string, cli: string, sessionId: string): AgentSessionHeartbeatEntry | null {
    return this.latestRecord(managerId)?.agent_sessions?.find((s) => s.cli === cli && s.session_id === sessionId) ?? null;
  }

  /**
   * 이 세션이 지금 턴 중이 **아닌 것이 확실한가** — 호스트가 이어져 있고 살아 있는 세션을 알려 오는데, 그 세션이 거기 없거나
   * 한가할 때다. 끊긴 호스트와 세션을 알리지 않는 매니저는 모르는 것이라 false 다.
   */
  sessionAtRest(managerId: string, cli: string, sessionId: string): boolean {
    if (!this.hostReachable(managerId) || !this.latestRecord(managerId)?.agent_sessions) return false;
    return agentSessionAcceptsPrompt(this.reportedSession(managerId, cli, sessionId)?.status)
      && agentSessionAcceptsPrompt(this.live.get(liveKey(managerId, cli, sessionId))?.status);
  }

  private latestRecord(managerId: string): InstanceRecord | undefined {
    return this.managerRecords().filter((r) => r.agent_id === managerId)
      .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))[0];
  }

  /** 서버가 아는 이 세션의 라이브 상태(없으면 null). */
  liveSnapshot(managerId: string, cli: string, sessionId: string): AgentSessionLiveSnapshot | null {
    const state = this.live.get(liveKey(managerId, cli, sessionId));
    return state ? this.snapshot(state) : null;
  }

  /**
   * 이 세션의 **라이브 권한 모드를 서버가 모르면** 매니저에게 물어 채운다(`info` — 프로세스가 살아 있으면 그 상태를
   * 싣는다). 모드는 프로세스가 뜨거나 모드가 바뀔 때만 밀려오고 목록 · 하트비트에는 상태만 실리므로, 서버가 다시 뜬
   * 뒤에는 누가 그 세션 화면을 열기 전까지 모르는 채로 남는다 — 그러면 묻지 않는 권한 모드의 operator 가 배포 때마다
   * 제안으로 돌아간다(docs/voice-operator.md "자동 전송").
   *
   * 이미 아는 값(매니저가 밀어 보낸 값)은 덮지 않는다 — 그쪽이 더 새롭다. 실패 · 답 없음 · 프로세스 없음은 조용히
   * "모른다" 로 남긴다(호출자는 모르는 모드를 묻는 모드로 다룬다). 같은 세션은 60초에 한 번만 묻고, 겹친 호출은 같은
   * 물음을 기다린다. `waitMs` 는 물음을 시작한 때부터 이 호출이 기다릴 상한이다 — 0 이면 묻기만 하고 돌아온다.
   */
  async learnLiveMode(accountId: string, userId: string, managerId: string, cli: string, sessionId: string, waitMs = 0): Promise<void> {
    const key = liveKey(managerId, cli, sessionId);
    const known = (state: LiveState | undefined) => !!state && (!!state.current_mode || state.config_options.some((o) => o.category === 'mode'));
    if (known(this.live.get(key))) return;
    let probe = this.modeProbes.get(key);
    if (!probe?.pending) {
      if (probe && Date.now() - probe.at < LIVE_MODE_PROBE_COOLDOWN_MS) return;
      // 스트림이 없는 매니저는 답할 수 없다 — 붙은 뒤의 호출이 다시 묻게 물은 것으로 치지 않는다.
      if (!accountId || !this.connectivity.isReachable(managerId)) return;
      const started: { at: number; pending?: Promise<void> } = { at: Date.now() };
      started.pending = (async () => {
        try {
          const rec = this.requireHost(accountId, managerId, cli);
          const result = await this.rpc<{ live?: unknown }>(managerId, cli, 'info', { account_id: accountId, session_id: sessionId }, userId);
          const reported = result?.live && typeof result.live === 'object' ? (result.live as ManagerStatePatch) : null;
          if (!reported) return; // 프로세스가 없다 — 뜰 때 매니저가 모드를 알린다
          const state = this.live.get(key) ?? await this.seedState(rec, managerId, cli, sessionId, {
            cwd: typeof reported.cwd === 'string' ? reported.cwd : '',
            title: typeof reported.title === 'string' ? reported.title : '',
            status: typeof reported.status === 'string' && STATUS_SET.has(reported.status) ? reported.status : 'idle',
            driver_user_id: null,
          }, reported);
          if (known(state)) return; // 기다리는 사이에 매니저가 알렸다
          this.applyPatch(state, {
            ...(reported.current_mode !== undefined ? { current_mode: reported.current_mode } : {}),
            ...(Array.isArray(reported.available_modes) ? { available_modes: reported.available_modes } : {}),
            ...(Array.isArray(reported.config_options) ? { config_options: reported.config_options } : {}),
          });
        } catch (err: any) {
          this.logService.debug('AgentSession', `live mode of ${cli}/${sessionId.slice(0, 8)} not learned: ${err?.message ?? err}`);
        } finally {
          started.pending = undefined;
        }
      })();
      this.modeProbes.set(key, started);
      probe = started;
    }
    const left = probe.at + waitMs - Date.now();
    if (!probe.pending || left <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([probe.pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, left); })]);
    if (timer) clearTimeout(timer);
  }

  messageChainDepth(managerId: string, cli: string, sessionId: string): number {
    return this.live.get(liveKey(managerId, cli, sessionId))?.messageChainDepth ?? 0;
  }

  currentTurnId(managerId: string, cli: string, sessionId: string): string | undefined {
    return this.live.get(liveKey(managerId, cli, sessionId))?.currentTurnId;
  }

  applyState(managerId: string, cli: string, sessionId: string, patch: ManagerStatePatch): AgentSessionLiveSnapshot {
    this.assertSessionId(sessionId);
    const key = liveKey(managerId, cli, sessionId);
    const state = this.live.get(key)
      ?? this.createStateFromManager(managerId, cli, sessionId, { cwd: '', title: '', status: 'idle', driver_user_id: null });
    if (!this.applyPatch(state, patch)) return this.snapshot(state);
    return this.emitUpdate(state, patch.reason || 'manager_patch');
  }

  // ─── 매니저 답과 메모리 상태 맞추기 ────────────────────────────────────

  /**
   * list / history RPC 답에 실린 매니저 쪽 상태로 메모리를 고친다.
   *   - 매니저가 status 를 주면 그대로(프로세스가 있는 쪽이 진실).
   *   - 매니저에 프로세스가 없는데(`null`) 메모리가 진행 중이면 idle 로 — 매니저 재시작·
   *     연결 단절로 마지막 상태 패치가 오지 못한 유령이다. `starting` 만은 open 이 아직
   *     진행 중일 수 있으므로 RPC open 타임아웃(120s) 동안 그대로 둔다.
   * 바뀌면 driver 에게 `agent_session_update` 를 보내 열려 있는 화면도 함께 고친다.
   */
  private reconcileWithManager(state: LiveState, reportedStatus: string | null, reason: string, observation?: ManagerStatePatch): void {
    if (observation && !this.acceptManagerState(state, observation)) return;
    if (!reportedStatus && state.pendingTurnId && Date.now() - (state.pendingTurnSince ?? 0) < STARTING_GRACE_MS) return;
    // An unchanged heartbeat still supersedes an older in-flight read. Do not
    // refresh updated_at here: an absent process must not extend starting's grace.
    state.revision = ++this.liveRevision;
    if (reportedStatus) {
      if (reportedStatus === state.status) return;
      state.status = reportedStatus;
      this.touchState(state);
      this.emitUpdate(state, reason);
      return;
    }
    if (!IN_FLIGHT_STATUSES.has(state.status) && state.status !== 'ready') return;
    if (state.status === 'starting' && Date.now() - state.updated_at < STARTING_GRACE_MS) return;
    state.status = 'idle';
    state.pendingTurnId = undefined;
    state.pendingTurnSince = undefined;
    state.currentTurnId = undefined;
    this.awaiting.delete(liveKey(state.manager_id, state.cli, state.session_id));
    this.touchState(state);
    this.emitUpdate(state, reason);
  }

  /**
   * 하트비트의 `agent_sessions`(이 매니저에 살아 있는 세션 전체) 로 메모리를 맞춘다 — 30초마다 온다.
   * 보고된 세션은 그 상태로, 보고에 없는데 메모리가 진행 중이면 idle 로(매니저 재시작·프로세스 사망·
   * 연결 단절로 마지막 패치를 못 받은 유령). `starting` 은 open 이 끝나기 전 하트비트가 먼저 올 수
   * 있으므로 open 타임아웃 동안 지킨다.
   */
  reconcileWithHeartbeat(managerId: string, reported: Array<ManagerStatePatch & { cli: string; session_id: string; status: string; mcp_session_ref?: string }>): number {
    // 새로 만든 세션의 MCP 연결 참조값 — 살아 있는 세션 목록 전체라 그대로 갈아 끼운다(죽은 세션의 참조는 사라진다).
    const refs = new Map<string, string>();
    for (const e of reported) {
      if (e && typeof e.mcp_session_ref === 'string' && e.mcp_session_ref && typeof e.session_id === 'string') refs.set(e.mcp_session_ref, e.session_id);
    }
    if (refs.size) this.mcpRefs.set(managerId, refs);
    else this.mcpRefs.delete(managerId);
    const byKey = new Map<string, ManagerStatePatch>();
    for (const e of reported) {
      if (e && typeof e.session_id === 'string' && typeof e.cli === 'string' && STATUS_SET.has(e.status)) byKey.set(liveKey(managerId, e.cli, e.session_id), e);
    }
    let changed = 0;
    for (const [key, state] of this.live) {
      if (state.manager_id !== managerId) continue;
      const observation = byKey.get(key);
      const before = state.status;
      this.reconcileWithManager(state, observation?.status ?? null, 'heartbeat', observation);
      if (state.status !== before) changed += 1;
    }
    return changed;
  }

  /**
   * MCP 연결이 `X-AWB-Session-Id` 로 보낸 값 → 그 연결의 세션 id. 불러온 세션은 세션 id 를 그대로 보내고, 새로 만든
   * 세션은 프로세스를 띄울 때 id 를 몰라 참조값(`pending-…`)을 보낸다 — 매니저가 하트비트로 알려 준 대응을 찾는다.
   * 모르는 값이면 null(호출자는 받은 값을 세션 id 로 본다).
   */
  resolveMcpSessionRef(managerId: string | undefined, ref: string | undefined): string | null {
    if (!managerId || !ref) return null;
    return this.mcpRefs.get(managerId)?.get(ref) ?? null;
  }

  /** 이 Runtime Host 의 프로세스가 모두 사라졌다 — 진행 중이던 세션을 idle 로 되돌린다. */
  markHostOffline(managerId: string): number {
    this.mcpRefs.delete(managerId);
    let changed = 0;
    for (const [key, state] of this.live) {
      if (state.manager_id !== managerId) continue;
      this.awaiting.delete(key); // 프로세스가 없으면 기다리던 요청도 없다
      state.pendingTurnId = undefined;
      state.pendingTurnSince = undefined;
      state.currentTurnId = undefined;
      if (!IN_FLIGHT_STATUSES.has(state.status) && state.status !== 'ready') continue;
      state.status = 'idle';
      this.touchState(state);
      this.emitUpdate(state, 'host_offline');
      changed += 1;
    }
    if (changed) this.logService.info('AgentSession', `Runtime Host ${managerId.slice(0, 8)} went away — ${changed} in-flight session(s) reset to idle`);
    return changed;
  }

  // ─── 내부 ────────────────────────────────────────────────────────────────

  private assertSessionId(sessionId: string): void {
    if (!SESSION_ID_RE.test(sessionId || '')) throw new AgentSessionError(400, 'session_id_invalid');
  }

  private normalizeSummary(cli: string, raw: any): AgentSessionSummary | null {
    if (!raw || typeof raw !== 'object') return null;
    const sessionId = typeof raw.session_id === 'string' ? raw.session_id : '';
    if (!SESSION_ID_RE.test(sessionId)) return null;
    return {
      cli,
      session_id: sessionId,
      cwd: typeof raw.cwd === 'string' ? raw.cwd.slice(0, CWD_MAX) : '',
      title: typeof raw.title === 'string' ? raw.title.slice(0, TITLE_MAX) : '',
      created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
      source: raw.source === 'awb' ? 'awb' : 'cli',
      size_bytes: typeof raw.size_bytes === 'number' ? raw.size_bytes : undefined,
      // 1 이상의 유한한 수만 받는다 — 이 칸을 모르는 구버전 매니저, 0, 수가 아닌 값은 "모름"이라 칸 자체를 두지 않는다.
      ...(typeof raw.context_tokens === 'number' && Number.isFinite(raw.context_tokens) && raw.context_tokens >= 1
        ? { context_tokens: Math.round(raw.context_tokens) }
        : {}),
    };
  }

  private normalizeEvent(raw: any, index: number, strict = false): AgentSessionEventRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const type = typeof raw.type === 'string' ? raw.type : '';
    if (!EVENT_TYPE_SET.has(type)) {
      if (strict) throw new AgentSessionError(400, 'event_type_invalid', `events[${index}].type=${type || '(empty)'}`);
      return null;
    }
    const payload = raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload) ? raw.payload : {};
    if (strict && JSON.stringify(payload).length > AGENT_SESSION_EVENT_PAYLOAD_MAX_CHARS) {
      throw new AgentSessionError(413, 'event_payload_too_large', `events[${index}] payload exceeds ${AGENT_SESSION_EVENT_PAYLOAD_MAX_CHARS} chars`);
    }
    const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : index + 1;
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 200) : `${seq}`,
      seq,
      turn_id: typeof raw.turn_id === 'string' ? raw.turn_id.slice(0, 64) : '',
      type,
      payload,
      created_at: typeof raw.created_at === 'string' ? raw.created_at : new Date().toISOString(),
    };
  }

  private async seedState(
    rec: InstanceRecord,
    managerId: string,
    cli: string,
    sessionId: string,
    seed: { cwd: string; title: string; status: string; driver_user_id: string | null },
    observation?: ManagerStatePatch,
  ): Promise<LiveState> {
    const existing = this.live.get(liveKey(managerId, cli, sessionId));
    if (existing) return existing;
    const name = await this.managerName(managerId, rec.hostname);
    // Manager events can create a state while the host name is being loaded.
    const arrived = this.live.get(liveKey(managerId, cli, sessionId));
    if (arrived) return arrived;
    const state = this.createState(managerId, name, cli, sessionId, seed);
    if (observation) this.acceptManagerState(state, observation);
    return state;
  }

  private createState(
    managerId: string,
    managerName: string,
    cli: string,
    sessionId: string,
    seed: { cwd: string; title: string; status: string; driver_user_id: string | null },
  ): LiveState {
    this.sweep();
    const state: LiveState = {
      revision: ++this.liveRevision,
      manager_id: managerId,
      manager_name: managerName,
      cli,
      session_id: sessionId,
      cwd: seed.cwd,
      title: seed.title,
      status: STATUS_SET.has(seed.status) ? seed.status : 'idle',
      current_mode: null,
      available_modes: [],
      config_options: [],
      available_commands: [],
      auth: null,
      logins_missing: null,
      resume_supported: false,
      last_error: null,
      last_error_code: null,
      driver_user_id: seed.driver_user_id,
      updated_at: Date.now(),
    };
    this.live.set(liveKey(managerId, cli, sessionId), state);
    return state;
  }

  private touchState(state: LiveState): void {
    state.revision = ++this.liveRevision;
    state.updated_at = Math.max(Date.now(), state.updated_at + 1);
  }

  private acceptManagerState(state: LiveState, patch: ManagerStatePatch): boolean {
    if (!patch.state_id || !Number.isSafeInteger(patch.state_seq) || patch.state_seq! < 0) {
      // Older managers cannot correlate observations with a dispatched turn.
      if (patch.status !== undefined) {
        state.pendingTurnId = undefined;
        state.pendingTurnSince = undefined;
      }
      return true;
    }
    if (state.retiredManagerStates?.has(patch.state_id)) return false;
    // Equal observations can arrive via heartbeat before their event batch. The
    // batch still carries permission requests/error details that must be applied.
    if (state.managerStateId === patch.state_id && patch.state_seq! < (state.managerStateSeq ?? -1)) return false;
    if (state.pendingTurnId) {
      if (patch.turn_id !== state.pendingTurnId) {
        if (Date.now() - (state.pendingTurnSince ?? 0) < STARTING_GRACE_MS) return false;
        state.currentTurnId = undefined;
      }
      state.pendingTurnId = undefined;
      state.pendingTurnSince = undefined;
    }
    if (state.managerStateId && state.managerStateId !== patch.state_id) {
      (state.retiredManagerStates ??= new Set()).add(state.managerStateId);
      if (state.retiredManagerStates.size > 8) state.retiredManagerStates.delete(state.retiredManagerStates.values().next().value!);
    }
    state.managerStateId = patch.state_id;
    state.managerStateSeq = patch.state_seq;
    return true;
  }

  private applyPatch(state: LiveState, patch: ManagerStatePatch): boolean {
    if (!this.acceptManagerState(state, patch)) return false;
    if (patch.status !== undefined) {
      if (typeof patch.status !== 'string' || !STATUS_SET.has(patch.status)) throw new AgentSessionError(400, 'status_invalid');
      state.status = patch.status;
      // 프로세스가 사라졌거나 닫혔다 — 기다리던 요청은 함께 사라졌다.
      if (patch.status === 'idle' || patch.status === 'closed') this.awaiting.delete(liveKey(state.manager_id, state.cli, state.session_id));
    }
    if (typeof patch.cwd === 'string') state.cwd = patch.cwd.slice(0, CWD_MAX);
    if (typeof patch.title === 'string') state.title = patch.title.slice(0, TITLE_MAX);
    if (patch.current_mode !== undefined) state.current_mode = patch.current_mode ? String(patch.current_mode).slice(0, 128) : null;
    if (patch.available_modes !== undefined) {
      state.available_modes = Array.isArray(patch.available_modes)
        ? patch.available_modes
          .filter((m) => m && typeof m.id === 'string')
          .slice(0, 32)
          .map((m) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id, description: typeof m.description === 'string' ? m.description : undefined }))
        : [];
    }
    if (patch.config_options !== undefined) {
      state.config_options = normalizeConfigOptions(patch.config_options);
    }
    // 이 세션의 선택지는 **이 세션의 것**이다(뜰 때의 어댑터·코어·로그인). 호스트 목록은 매니저가
    // `session_options` 로 새 세션의 것을 묻는다 — 그걸 모르는 매니저·어댑터일 때만 세션 보고를 쓴다.
    if (patch.config_options !== undefined && !this.hostModels.listsFromProbes(state.manager_id, state.cli)) {
      this.hostModels.noteObservedConfigOptions(state.manager_id, state.cli, state.config_options);
      // 살아 있는 어댑터가 보고한 모델 목록은 이 화면만의 지식이 아니다 — 모델을
      // 보여주는 모든 화면의 단일 출처로 올려보낸다(티켓: mission/session/chat 의
      // 목록이 서로 달랐다). 하트비트 열거가 실패하는 CLI 에서는 이것이 유일한 출처다.
      const reportedModels = state.config_options
        .filter((o) => o.category === 'model')
        .flatMap((o) => o.options.map((opt) => opt.value));
      // 이름도 함께 넘긴다 — 팀 슬롯·Agent 다이얼로그가 세션과 같은 이름(`Opus 5.5`)으로 그리게.
      if (reportedModels.length) {
        this.hostModels.noteObservedModels(state.manager_id, state.cli, reportedModels, modelLabelsFromOptions(state.config_options));
      }
      // 선택지는 어댑터가 살아 있어야 알 수 있다 — 새 세션 모달이 세션 없이도 고를 수 있게 남긴다(best-effort).
      void this.rememberKnownOptions(state.manager_id, state.cli, state.config_options)
        .catch((err) => this.logService.debug('AgentSession', `known config options cache failed: ${err?.message ?? err}`));
    }
    if (patch.available_commands !== undefined) state.available_commands = normalizeCommands(patch.available_commands);
    if (patch.auth !== undefined) state.auth = normalizeAuth(patch.auth);
    if (patch.logins_missing !== undefined) state.logins_missing = str(patch.logins_missing, 200) || null;
    if (patch.resume_supported !== undefined) state.resume_supported = !!patch.resume_supported;
    if (patch.last_error !== undefined) {
      state.last_error = patch.last_error ? String(patch.last_error).slice(0, 4000) : null;
      // 문구가 바뀌면 코드도 그 문구의 것이어야 한다 — 이전 오류의 코드가 남아 엉뚱한 버튼을 내지 않게.
      state.last_error_code = state.last_error && typeof patch.last_error_code === 'string'
        ? patch.last_error_code.slice(0, 64)
        : null;
    }
    this.touchState(state);
    return true;
  }

  private sweep(): void {
    const cutoff = Date.now() - LIVE_TTL_MS;
    for (const [key, state] of this.live) {
      if (state.updated_at < cutoff) this.live.delete(key);
    }
  }

  snapshot(state: LiveState): AgentSessionLiveSnapshot {
    return {
      manager_id: state.manager_id,
      manager_name: state.manager_name,
      cli: state.cli,
      session_id: state.session_id,
      cwd: state.cwd,
      title: state.title,
      status: state.status,
      current_mode: state.current_mode,
      available_modes: state.available_modes,
      config_options: state.config_options,
      available_commands: state.available_commands,
      auth: state.auth,
      logins_missing: state.logins_missing,
      resume_supported: state.resume_supported,
      last_error: state.last_error,
      last_error_code: state.last_error_code,
      driver_user_id: state.driver_user_id,
      updated_at: iso(state.updated_at),
    };
  }

  /** `turnId` — 매니저의 상태 패치가 말하는 턴. 서버 안에서만 쓴다(`prompt_failed` 가 어느 프롬프트인지). */
  private emitUpdate(state: LiveState, reason: string, turnId?: string): AgentSessionLiveSnapshot {
    const snap = this.snapshot(state);
    // driver 가 없어도 서버 안에서는 흘려보낸다(작업 보고) — 사용자 SSE 는 driver 에게만 간다(event-registry).
    activityEvents.emit('agent_session_update', {
      session: snap,
      reason,
      ...(typeof turnId === 'string' && turnId ? { turn_id: turnId } : {}),
      driver_user_id: state.driver_user_id,
      timestamp: snap.updated_at,
    });
    return snap;
  }

  /**
   * 세션을 (다시) 띄울 수 있는 요청에 싣는 operator 지침 — 등록된 operator 세션이면 `{ version, text }`, 아니면 null
   * (docs/voice-operator.md "지침"). 지침을 못 읽어도 프롬프트는 보낸다: 그때는 필드를 비워(undefined) 매니저가
   * 이미 받은 판을 그대로 쓰게 한다 — null 로 보내면 "operator 가 아니다" 로 읽힌다.
   */
  private async operatorInstructions(managerId: string, cli: string, sessionId: string): Promise<OperatorInstructions | null | undefined> {
    try {
      return await operatorInstructionsForSession(this.dataSource, { manager_id: managerId, cli, session_id: sessionId });
    } catch (err: any) {
      this.logService.warn('AgentSession', `operator instructions unavailable: ${err?.message ?? err}`);
      return undefined;
    }
  }

  private emitRequest(fields: Omit<AgentSessionRequestPayload, 'issued_at'>): void {
    const payload: AgentSessionRequestPayload = { ...fields, issued_at: new Date().toISOString() };
    activityEvents.emit('agent_session_request', payload);
  }
}
