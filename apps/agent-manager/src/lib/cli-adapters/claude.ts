// Claude CLI adapter — argv/format/parse logic for `claude --print` and
// `claude --input-format stream-json --output-format stream-json`.

import { promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stdioStart, type AccountMcpLaunch, type AccountMcpServer } from '../account-mcp-servers.js';
import { resolveCliBin } from '../cli-resolver.js';
import { log } from '../logging.js';
import { runCapturedCommand } from '../runtime/probe-command.js';
import { scanBinaryStrings, latestPerFamily, dedupe } from './model-introspect.js';
import {
  ADAPTER_CAPABILITIES,
  type AdapterCredential,
  type AdapterMcpContext,
  type AgentCredentialMeta,
  CliAdapter,
  type CliTrustMeta,
  type CliUsageSnapshot,
  HARNESS_SPEC_KEYS,
  type HarnessSpec,
  PARSE_STAGE,
  type OneshotSpec,
  type ParseResult,
  type PermissionAnswer,
  type PermissionPrompt,
  type SessionSpec,
  type SpawnDescriptor,
  type TurnImage,
} from './base.js';
import {
  type EffectivePermissionPolicy,
  type PermissionCapabilities,
  type PermissionTier,
  TIER_FLAG_PERMISSION_CAPABILITIES,
  permissionPolicyOrDefault,
} from '../permission-policy.js';

const { PERSISTENT_SESSION, NATIVE_MCP } = ADAPTER_CAPABILITIES;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

declare const CLAUDE_SESSION_ID: unique symbol;
export type ClaudeSessionId = string & { readonly [CLAUDE_SESSION_ID]: true };

/**
 * Claude CLI의 `--session-id`/`--resume` 경계는 UUID만 허용한다. AWB의 room
 * key나 ticket/role 복합 key는 대화 식별자로는 유효하지만 provider session
 * id가 아니다. 기존 key는 안정적인 UUID로 변환해 재시작·동시 dispatch에서도
 * 같은 대화는 같은 provider session을, 다른 대화는 다른 session을 사용한다.
 */
export function resolveClaudeSessionId(value: string): ClaudeSessionId {
  if (UUID_PATTERN.test(value)) return value as ClaudeSessionId;

  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex'))
    .update('awb:claude-session:v1\0', 'utf8')
    .update(value, 'utf8')
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as ClaudeSessionId;
}

/** Baseline --allowedTools every AWB subagent needs to talk to the board.
 *  Harness allowed_tools entries are APPENDED — replacing the baseline would
 *  cut the spawned CLI off from the AWB MCP surface it reports through. */
const BASE_ALLOWED_TOOLS = 'mcp__awb__*,mcp__host__*';

/** Role prompt + harness system_prompt_append, joined for
 *  --append-system-prompt. Append-only: the role prompt always survives. */
function composeSystemPrompt(rolePrompt: string, harness?: HarnessSpec | null): string {
  return [rolePrompt || '', harness?.system_prompt_append || '']
    .filter((s) => s.trim().length > 0)
    .join('\n\n');
}

function composeAllowedTools(harness?: HarnessSpec | null): string {
  const extra = (harness?.allowed_tools ?? []).filter(
    (t) => typeof t === 'string' && t.trim().length > 0,
  );
  return [BASE_ALLOWED_TOOLS, ...extra].join(',');
}

function disallowedToolsArgs(harness?: HarnessSpec | null): string[] {
  const list = (harness?.disallowed_tools ?? []).filter(
    (t) => typeof t === 'string' && t.trim().length > 0,
  );
  return list.length > 0 ? ['--disallowedTools', list.join(',')] : [];
}

/** claude CLI 가 실제로 받는 `--permission-mode` 값 집합. 여기 없는 값은
 *  플래그를 만들지 않고(= CLI 하드 실패 방지) tier 의 대표 모드로 접힌다. */
const CLAUDE_PERMISSION_MODES = new Set([
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'manual',
  'dontAsk',
  'plan',
]);

/** legacy harness 문자열 → claude 가 아는 모드. `default` 는 CLI 가 모르는
 *  AWB 쪽 표기라 `auto` 로 정규화한다. 미인식 값은 null. */
function normalizeClaudeMode(raw?: string | null): string | null {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) return null;
  if (v === 'default') return 'auto';
  return CLAUDE_PERMISSION_MODES.has(v) ? v : null;
}

/**
 * 승인 경로가 있는 세션(docs/orchestration.md "실행 승인")에서만: CLI 가 권한 요청을 묻는 대신 stdio
 * 로 내보내게 한다. `trusted` 는 애초에 묻지 않으므로(스킵 플래그) 붙이지 않는다.
 */
function permissionPromptArgs(
  permissionPrompt: SessionSpec['permissionPrompt'],
  policy?: EffectivePermissionPolicy | null,
  harness?: HarnessSpec | null,
): string[] {
  if (permissionPrompt !== 'stdio') return [];
  if (permissionPolicyOrDefault(policy, harness?.permission_mode).tier === 'trusted') return [];
  return ['--permission-prompt-tool', 'stdio'];
}

/** tier 를 대표하는 claude 모드 — harness 가 같은 tier 의 구체적인 모드를
 *  지정하지 않았을 때 쓴다. */
const CLAUDE_TIER_MODE: Record<Exclude<PermissionTier, 'trusted'>, string> = {
  strict: 'plan',
  approve: 'acceptEdits',
};

/**
 * effective permission policy → claude 실행 권한 플래그 (ticket 5851e435).
 *
 * `trusted` 는 항상 `--dangerously-skip-permissions` 다. 이 플래그가
 * bypassPermissions 를 핀하므로 `--permission-mode` 와 함께 쓰면 후자가
 * 무의미해진다 — 그래서 둘은 상호 배타적이다. 예전에는 harness
 * `permission_mode` 가 하나라도 걸려 있으면 무조건 스킵 플래그를 버렸는데,
 * 그 탓에 `trusted` 로 표시된 에이전트도 account trust 대화상자에 걸려
 * Pending 으로 떨어졌다.
 *
 * `approve`/`strict` 는 `--permission-mode` 로 내려간다. 보드 harness 가
 * **같은 tier 안의** 구체적 모드를 지정했으면 그 문자열을 그대로 쓰고(운영자
 * 의도 보존 — legacy 경로에서는 항상 이쪽이라 종전 argv 가 그대로 재현된다),
 * 아니면 tier 대표 모드를 쓴다.
 */
function permissionArgs(
  policy: EffectivePermissionPolicy | null | undefined,
  harness: HarnessSpec | null | undefined,
): string[] {
  const effective = permissionPolicyOrDefault(policy, harness?.permission_mode);
  if (effective.tier === 'trusted') return ['--dangerously-skip-permissions'];
  const harnessMode = normalizeClaudeMode(effective.harnessMode);
  const mode = harnessMode && effective.harnessTier === effective.tier
    ? harnessMode
    : CLAUDE_TIER_MODE[effective.tier];
  return ['--permission-mode', mode];
}

// 스캔이 실패했을 때의 폴백으로 **구체 모델 id 를 하드코딩하지 않는다.** 그런 목록은
// 정의상 썩고(모델이 나올 때마다 사람이 범프해야 한다), 하류에서 실제 열거 결과와
// 구분되지 않아 "스캔이 통째로 실패함" 을 "목록이 좀 오래됨" 처럼 보이게 한다 —
// Windows shim 을 스캔하던 ralf 가 CLI 를 올려도 Opus 5.5 를 영영 못 본 것이 그
// 비용이었다. 그리고 애초에 불필요하다: 아래 listModels 가 항상 함께 반환하는
// alias(opus/sonnet/haiku/fable)가 설치된 CLI 에서 각 family 의 최신을 자동으로
// 따라가므로, 스캔이 실패한 바로 그 상황에서 alias 만으로 이미 썩지 않는 정답이 된다.
// 구체 id 를 핀해야 하면 UI 의 자유 입력 탈출구를 쓴다.

// Claude Code 2.1.220 embeds the newest opus/sonnet ids as major-only
// (`claude-opus-5`), while older ids may still carry a minor
// (`claude-opus-4-8`). Keep each numeric component short and require a clean
// boundary so dated ids and suffixed variants never enter latestPerFamily().
//
// **모든 family 가 같은 모양을 쓴다.** 예전에는 fable 만 minor 자리가 없어서
// (`fable-\d{1,2}`) `claude-fable-5-1` 이 통째로 탈락했다 — 뒤의 `-1` 이 경계
// lookahead 에 걸려 매치 자체가 성립하지 않는다. 그래서 설치된 CLI 가 Fable 5.1 을
// 지원하는데도(2.1.281 바이너리에 그 문자열이 실재한다) 모델 목록에 영영 오르지
// 못했고, 큐레이션 폴백에도 없어 어느 경로로도 고를 수 없었다. family 마다 규칙을
// 다르게 두면 이런 구멍이 조용히 생긴다.
export const CLAUDE_MODEL_SCAN_PATTERN =
  /claude-(?:opus|sonnet|haiku|fable)-\d{1,2}(?:-\d{1,2})?(?![\w-])/g;

// Claude `--effort` accepts a tier set that shifts across CLI releases: `xhigh`
// was dropped once (ticket 3188fd1b — a stale preset then hard-failed every
// dispatch with `option '--effort <level>' argument 'xhigh' is invalid`) and is
// back in 2.1.3xx (`low, medium, high, xhigh, max`). A list written down here
// rots either way — the old one folded a chosen `xhigh` into `max` for every
// ticket, chat and report run once the CLI took `xhigh` again. So the accepted
// set is read from the installed CLI itself (`claude --help`), refreshed with
// the model list. A value it does not list is omitted (CLI default, never a
// spawn hard-fail); before the help has been read, a level-shaped value passes
// through — the pickers only offer what the session adapter reported.
const EFFORT_SHAPE = /^[a-z][a-z0-9_-]{0,31}$/;
let claudeEffortLevels: { bin: string; levels: string[] } | null = null;
const loggedOmittedEfforts = new Set<string>();

/**
 * The levels listed after `--effort <level>` in `claude --help`, e.g.
 * `(low, medium, high, xhigh, max)` on the option's wrapped description lines.
 * Null when the help names no such option or list.
 */
export function parseClaudeEffortLevels(help: string): string[] | null {
  const lines = help.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*--effort\b/.test(line));
  if (start < 0) return null;
  let block = lines[start];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*-/.test(line) || !line.trim()) break;
    block += ` ${line.trim()}`;
  }
  const listed = /\(([^)]*)\)/.exec(block)?.[1];
  if (!listed) return null;
  const levels = listed.split(',').map((level) => level.trim().toLowerCase()).filter((level) => EFFORT_SHAPE.test(level));
  return levels.length ? levels : null;
}

/** Read the installed CLI's `--effort` levels (cached per binary). Never throws. */
export async function refreshClaudeEffortLevels(bin: string): Promise<string[] | null> {
  try {
    const result = await runCapturedCommand(bin, ['--help'], { timeoutMs: 10_000, maxOutput: 256 * 1024 });
    const levels = result.healthy ? parseClaudeEffortLevels(result.output) : null;
    if (levels) claudeEffortLevels = { bin, levels };
    else log(`[claude] could not read the --effort levels from \`${bin} --help\` (${result.reason ?? 'no level list'}) — efforts pass through unchecked`);
    return levels;
  } catch (err: any) {
    log(`[claude] \`${bin} --help\` failed: ${err?.message ?? err} — efforts pass through unchecked`);
    return null;
  }
}

/** Test seam: what the last `--help` read found. */
export function setClaudeEffortLevelsForTest(value: { bin: string; levels: string[] } | null): void {
  claudeEffortLevels = value;
  loggedOmittedEfforts.clear();
}

/** The effort to pass as `--effort`, or null to omit the flag (CLI default). */
export function normalizeEffort(effort?: string | null): string | null {
  if (!effort) return null;
  const v = String(effort).trim().toLowerCase();
  // `default` is the session pickers' "no pin" row, not a CLI level.
  if (!v || v === 'default' || !EFFORT_SHAPE.test(v)) return null;
  const accepted = claudeEffortLevels?.levels;
  if (accepted && !accepted.includes(v)) {
    if (!loggedOmittedEfforts.has(v)) {
      loggedOmittedEfforts.add(v);
      log(`[claude] effort "${v}" is not one of this CLI's levels (${accepted.join(', ')}) — running with the CLI default`);
    }
    return null;
  }
  return v;
}

// cli_home_dir별 `.claude.json` read-modify-write 뮤텍스(아래 ensureWorkspaceTrust
// 용) — 같은 에이전트 밑에서 서로 다른 cwd로 향하는 두 동시 디스패치가 이 뮤텍스
// 없이는 공유 파일에 대한 read-modify-write를 레이스해 한쪽이 심은 entry를
// 잃어버릴 수 있다. run-provisioner.ts의 withFolderLock / WorktreeManager의
// #withPoolLock과 동일한 chained-promise 뮤텍스 모양을 그대로 따온 것 — 이
// 파일이 지키는 자원(cli-home당 JSON 파일 하나)이 claude 어댑터 로컬이라 여기에
// 별도로 둔다.
const trustSeedLocks = new Map<string, Promise<void>>();

async function withTrustSeedLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = trustSeedLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const composed = prev.then(() => mine);
  trustSeedLocks.set(key, composed);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (trustSeedLocks.get(key) === composed) trustSeedLocks.delete(key);
  }
}

/**
 * 테스트 전용 드레인 훅(ticket 152e3606 리뷰 반영) — 호출 시점 기준으로
 * 대기 중이거나 진행 중인 `ensureWorkspaceTrust` 호출을 전부 기다린다.
 * event-dispatcher.ts는 bypassPermissions 티켓 디스패치에서 이 시딩을
 * 의도적으로 fire-and-forget(await 없이)으로 던진다 — await를 걸면 동시
 * 디스패치 처리 순서를 흔들기 때문이다(dispatch-inflight-guard.test.mjs
 * 참고). 그런데 그 결과로 `handleTrigger`가 resolve된 뒤에도 이 백그라운드
 * 쓰기가 남아있을 수 있어서, `afterEach`가 곧바로 cli-home 임시 디렉터리를
 * `fs.rm(recursive)`로 지우는 테스트에서는 그 삭제와 이 쓰기가 레이스해
 * `ENOTEMPTY`가 날 수 있다. 그런 테스트의 `afterEach`는 임시 디렉터리를
 * 지우기 전에 이 함수를 호출해야 한다. 실제 운영 코드는 호출하지 않는다 —
 * cli-home은 에이전트 전체 수명 동안 유지되므로 이 레이스가 사실상
 * 발생하지 않는다.
 */
export async function _drainTrustSeedLocksForTests(): Promise<void> {
  await Promise.allSettled([...trustSeedLocks.values()]);
}

export class ClaudeCliAdapter extends CliAdapter {
  static cliType = 'claude';

  constructor() {
    super();
    this.capabilities = new Set([PERSISTENT_SESSION, NATIVE_MCP]);
  }

  /** `claude update` — "Check for updates and install if available". */
  cliUpdate(): { args: string[]; label: string } | null {
    return { args: ['update'], label: 'claude update' };
  }

  updatePackage(): string | null {
    return '@anthropic-ai/claude-code';
  }

  resolveBin(configured?: string | null): string {
    return resolveCliBin('claude', configured);
  }

  /** Claude maps the full harness surface onto CLI flags. */
  harnessKeys(): ReadonlyArray<keyof HarnessSpec> {
    return HARNESS_SPEC_KEYS;
  }

  buildOneshotSpawn({ rolePrompt, taskText, mcpConfigPath, model, harness, effort, ultracode, permission }: OneshotSpec): SpawnDescriptor {
    // Ticket-level effort preset → claude `--effort` (session-level flag).
    // Omitted when unset so the CLI keeps its default. `ultracode` is NOT a
    // flag — it's a prompt keyword: appending the literal word opts the
    // spawned Claude Code subagent into multi-agent orchestration, so it goes
    // onto the task text rather than argv.
    const finalTaskText = ultracode ? `${taskText}\n\nultracode` : taskText;
    const effortArg = normalizeEffort(effort);
    return {
      args: [
        // Per-agent default model (Agent.model) or harness/effort override —
        // spawn sites fold the precedence into `model`. Omitted when unset
        // so the CLI keeps its own default — preserves prior behaviour.
        ...(model ? ['--model', model] : []),
        ...(effortArg ? ['--effort', effortArg] : []),
        '--print',
        // 배치 전용 `json` 모드가 아니라 stream-json — 매니저의 #wireStdioCapture가
        // 실행 중에 turn별 `assistant`/tool_use 이벤트를 보게 하기 위함이다.
        // _scanForCommentTool은 그 shape만 인식하는데, NATIVE_MCP라 배치 모드의
        // 단일 종료 시점 블롭이 유일한 대안 소스이고 그마저도 exit 핸들러가 이미
        // 답을 필요로 하는 시점 이후에나 도착한다(ticket 3feaf80f). --print와
        // --output-format=stream-json을 같이 쓸 때는 CLI가 --verbose를 요구한다.
        '--verbose',
        '--output-format',
        'stream-json',
        '--mcp-config',
        mcpConfigPath ?? '',
        '--strict-mcp-config',
        '--allowedTools',
        composeAllowedTools(harness),
        '--append-system-prompt',
        composeSystemPrompt(rolePrompt, harness),
        ...disallowedToolsArgs(harness),
        ...permissionArgs(permission, harness),
        finalTaskText,
      ],
      stdio: ['ignore', 'pipe', 'pipe'],
      needsMcpConfig: true,
    };
  }

  buildSessionSpawn({ rolePrompt, mcpConfigPath, model, harness, effort, ultracode, sessionMode, sessionId, permission, permissionPrompt }: SessionSpec): SpawnDescriptor {
    // Session ultracode is best-effort and applied at SESSION CREATION only:
    // a persistent session has no single "task text" arg, so we fold the
    // `ultracode` keyword into the composed system prompt here. Follow-up
    // turns into the live child can't re-arm it (the flag/keyword are fixed at
    // spawn, same as harness).
    const systemPrompt = composeSystemPrompt(rolePrompt, harness);
    const finalSystemPrompt = ultracode
      ? `${systemPrompt}${systemPrompt ? '\n\n' : ''}ultracode`
      : systemPrompt;
    const effortArg = normalizeEffort(effort);
    const claudeSessionId = sessionId ? resolveClaudeSessionId(sessionId) : null;
    return {
      args: [
        ...(claudeSessionId && sessionMode === 'resume' ? ['--resume', claudeSessionId] : []),
        ...(claudeSessionId && sessionMode === 'persistent' ? ['--session-id', claudeSessionId] : []),
        ...(model ? ['--model', model] : []),
        ...(effortArg ? ['--effort', effortArg] : []),
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--mcp-config',
        mcpConfigPath ?? '',
        '--strict-mcp-config',
        '--allowedTools',
        composeAllowedTools(harness),
        '--append-system-prompt',
        finalSystemPrompt,
        ...disallowedToolsArgs(harness),
        ...permissionArgs(permission, harness),
        ...permissionPromptArgs(permissionPrompt, permission, harness),
      ],
      stdio: ['pipe', 'pipe', 'pipe'],
      needsMcpConfig: true,
    };
  }

  async accountMcp(servers: readonly AccountMcpServer[]): Promise<AccountMcpLaunch> {
    return {
      config: Object.fromEntries(servers.map((server) => [server.name, server.transport === 'stdio'
        ? { type: 'stdio', ...stdioStart(server) }
        : { type: server.transport, url: server.url, headers: server.headers }])),
      args: [], env: {}, skipped: [],
    };
  }

  async hasPersistedSession(cliHomeDir: string | null | undefined, sessionId: string): Promise<boolean> {
    if (!cliHomeDir || !sessionId) return false;
    const filename = `${resolveClaudeSessionId(sessionId)}.jsonl`;
    const projectsDir = join(cliHomeDir, 'projects');
    let projects;
    try {
      projects = await fsp.readdir(projectsDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      try {
        await fsp.access(join(projectsDir, project.name, filename));
        return true;
      } catch {
        /* 다른 project에서 같은 session UUID를 계속 찾는다 */
      }
    }
    return false;
  }

  formatTurn(text: string, images?: TurnImage[]): string {
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: String(text) }];
    if (Array.isArray(images)) {
      for (const img of images) {
        if (!img || typeof img.data !== 'string' || !img.data) continue;
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: img.media_type || 'image/png',
            data: img.data,
          },
        });
      }
    }
    const obj = {
      type: 'user',
      message: { role: 'user', content },
    };
    return JSON.stringify(obj);
  }

  /** stream-json `assistant` events: join the text blocks of one message. */
  extractAssistantText(raw: any): string | null {
    if (!raw || typeof raw !== 'object' || raw.type !== 'assistant') return null;
    const content = raw.message?.content;
    if (!Array.isArray(content)) return null;
    const text = content
      .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text.trim())
      .filter(Boolean)
      .join('\n');
    return text || null;
  }

  parseStdoutLine(line: string): ParseResult {
    let obj: any = null;
    try {
      obj = JSON.parse(line);
    } catch {
      /* non-JSON; manager treats as null */
    }
    if (!obj) {
      return { stage: null, isResult: false, isError: false, raw: null };
    }
    return {
      stage: obj.type === 'assistant' ? PARSE_STAGE.COMPOSING : PARSE_STAGE.THINKING,
      isResult: obj.type === 'result',
      isError: obj.is_error === true,
      raw: obj,
    };
  }

  collectOneshotResult(_lines: string[]): string | null {
    return null;
  }

  /**
   * Extract usage from a Claude `result` event — the SAME shape whether it
   * came from `--output-format json` (one-shot) or the final event of a
   * `stream-json` turn (persistent session; ticket 6dd3f968 confirmed this
   * fires once per TURN, not once per process — `base-session-manager.ts`'s
   * turn-end detection already keys off `isResult` for exactly this reason).
   * Real captured shape (auth-failure sample, all-zero but structurally
   * identical to a priced success):
   *   {"type":"result",...,"total_cost_usd":0,"usage":{"input_tokens":0,
   *    "cache_creation_input_tokens":0,"cache_read_input_tokens":0,
   *    "output_tokens":0,...}}
   * `total_cost_usd` lives at the TOP level of the event, not inside `usage`.
   */
  extractUsage(raw: any): CliUsageSnapshot | null {
    if (!raw || typeof raw !== 'object' || raw.type !== 'result') return null;
    const usage = raw.usage;
    if (!usage || typeof usage !== 'object') return null;
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      input_tokens: num(usage.input_tokens),
      output_tokens: num(usage.output_tokens),
      cache_read_input_tokens: num(usage.cache_read_input_tokens),
      cache_creation_input_tokens: num(usage.cache_creation_input_tokens),
      total_cost_usd: num(raw.total_cost_usd),
    };
  }

  /**
   * Enumerate the models this claude install accepts for `--model`. Two parts:
   *   - aliases (opus/sonnet/haiku/fable) — stable, friendly, auto-track the
   *     latest of each family; always offered.
   *   - concrete ids — extracted from the installed binary's embedded model
   *     list (per-install dynamic), reduced to the newest of each family.
   * If binary introspection yields nothing (resolution failed / unusual
   * build), fall back to a curated id set so the dropdown is still useful.
   * The returned ids are accepted by `--model` but may exceed what the
   * agent's *account* can access — the UI keeps a free-text escape hatch.
   */
  async listModels(): Promise<string[]> {
    const aliases = ['opus', 'sonnet', 'haiku', 'fable'];
    let dynamic: string[] = [];
    let scanned: string | null = null;
    try {
      scanned = this.resolveBin();
      // The accepted `--effort` levels move with the same binary — refresh them alongside.
      void refreshClaudeEffortLevels(scanned);
      // Accept clean `family-major` and `family-major-minor` forms. Numeric
      // components are capped at 1-2 digits so dated build ids are rejected;
      // the trailing lookahead also drops -v1/-fast and compound variants.
      dynamic = latestPerFamily(await scanBinaryStrings(scanned, CLAUDE_MODEL_SCAN_PATTERN));
    } catch {
      dynamic = [];
    }
    // 실패를 **소리내어** 알린다. 예전에는 조용히 하드코딩 목록으로 내려가서, 스캔이
    // 통째로 실패한 호스트가 "목록이 좀 오래됐다" 처럼 보였다 — 실제로는 재열거로 절대
    // 낫지 않는 상태였고, 그 구분이 화면에도 로그에도 없어서 진단이 며칠 걸렸다.
    if (!dynamic.length) {
      log(
        `[claude] model scan found no ids in ${scanned ?? '<unresolved bin>'} — ` +
          'offering family aliases only. Concrete ids will stay missing until the scan works ' +
          '(on Windows check that resolveBin is not handing back a batch shim).',
      );
    }
    return dedupe([...aliases, ...dynamic]);
  }

  configDirEnv(): string {
    // Claude CLI honors CLAUDE_CONFIG_DIR; setting it redirects ~/.claude
    // (settings, plugins, projects, sessions) to the per-agent dir so
    // multi-tenant managers don't cross-contaminate state.
    return 'CLAUDE_CONFIG_DIR';
  }

  authEnvKeys(): string[] {
    // ANTHROPIC_API_KEY overrides the .credentials.json the adapter wrote
    // into the per-agent cli-home; ANTHROPIC_AUTH_TOKEN is the OAuth-bearer
    // counterpart used by some claude integrations. Both are stripped from
    // the child env when a per-agent credential is configured so the
    // operator's shell-level auth doesn't silently win.
    return ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
  }

  /**
   * Read `<cliHomeDir>/.credentials.json` and surface enough metadata for
   * AWB to flag agents whose OAuth token is about to expire. The file
   * shape claude writes:
   *
   *   { "claudeAiOauth": { "accessToken": "...", "refreshToken": "...",
   *                        "expiresAt": <unix-ms>, ... } }
   *
   * `expiresAt` ticks forward whenever the CLI silently rotates the
   * access token (refreshToken roundtrip), so re-reading on every
   * heartbeat gives AWB a live view rather than a stale "spawn-time"
   * snapshot.
   *
   * Return values:
   *   - file present + parses + has claudeAiOauth → kind:'subscription'
   *     with `expires_at_ms` and `refresh_token_present` from the file.
   *     refresh_token absence is the more dangerous case (any expiry =
   *     hard re-auth) so we surface it explicitly.
   *   - file present + does NOT match expected shape → kind:'unknown'.
   *     Surfaces "you've pointed me at something I don't recognize"
   *     instead of silently appearing healthy.
   *   - file absent → null. Caller treats this as "api_key mode" or
   *     "operator HOME unavailable" depending on context the heartbeat
   *     provider has access to.
   *
   * Errors never throw — best-effort read; any I/O / parse failure
   * collapses to `null` so the heartbeat never wedges on credential
   * inspection.
   */
  async readCredentialMeta(cliHomeDir: string): Promise<AgentCredentialMeta | null> {
    const path = join(cliHomeDir, '.credentials.json');
    let raw: string;
    try {
      raw = await fsp.readFile(path, 'utf8');
    } catch (err: any) {
      // ENOENT is the normal "no subscription file here" case (api_key
      // mode, or operator HOME never had `claude login` run). Anything
      // else (EACCES on a permission-tightened dir, etc.) collapses
      // identically — the admin UI just sees no metadata and falls
      // through to the existing legacy display.
      if (err?.code === 'ENOENT') return null;
      return null;
    }
    let parsed: any = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Present-but-corrupt — surface as unknown so an operator notices
      // the file exists but the manager can't read it (rather than
      // letting it look "healthy with no expiry data").
      return { kind: 'unknown', expires_at_ms: null, refresh_token_present: false };
    }
    const oauth = parsed?.claudeAiOauth;
    if (!oauth || typeof oauth !== 'object') {
      return { kind: 'unknown', expires_at_ms: null, refresh_token_present: false };
    }
    const expires =
      typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt)
        ? oauth.expiresAt
        : null;
    const refresh_token_present = typeof oauth.refreshToken === 'string' && oauth.refreshToken.length > 0;
    return { kind: 'subscription', expires_at_ms: expires, refresh_token_present };
  }

  /** Claude 는 세 등급 모두 전용 플래그를 갖지만, `--print` 일회성 실행에는 실행 중 권한 요청을
   *  밖으로 노출하는 훅이 없어 `approve` 는 AWB 승인 요청을 만들지 못한다 —
   *  {@link TIER_FLAG_PERMISSION_CAPABILITIES} 참고 (ticket 5851e435). stream-json **세션**은
   *  예외다: `--permission-prompt-tool stdio` 로 요청을 stdio 에 실을 수 있고, 승인 경로가 있는
   *  방(미션)에서만 매니저가 그 길을 연다 — {@link supportsStdioPermissionPrompt}. */
  permissionCapabilities(): PermissionCapabilities {
    return TIER_FLAG_PERMISSION_CAPABILITIES;
  }

  /**
   * `--permission-prompt-tool stdio` (Claude Agent SDK 의 `canUseTool` 과 같은 프로토콜): 권한이
   * 필요한 도구 호출마다 CLI 가 stdout 에 `control_request`(subtype `can_use_tool`)를 쓰고 stdin 의
   * `control_response` 를 기다린다. stream-json 입력 세션에서만 성립한다(답을 쓸 stdin 이 있어야 한다).
   */
  supportsStdioPermissionPrompt(): boolean {
    return true;
  }

  parsePermissionPrompt(raw: any): PermissionPrompt | null {
    if (!raw || raw.type !== 'control_request' || raw.request?.subtype !== 'can_use_tool') return null;
    const requestId = typeof raw.request_id === 'string' ? raw.request_id : '';
    if (!requestId) return null;
    const req = raw.request;
    const toolName = typeof req.tool_name === 'string' ? req.tool_name : 'unknown tool';
    return {
      requestId,
      toolName,
      title: typeof req.title === 'string' ? req.title : (typeof req.display_name === 'string' ? req.display_name : ''),
      description: typeof req.description === 'string' ? req.description : '',
      input: req.input ?? {},
      suggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [],
      // AskUserQuestion 은 터미널 앞의 사람에게 묻는 도구다. AWB 가 띄운 CLI 앞에는 아무도 없다.
      interactiveOnly: toolName === 'AskUserQuestion',
      raw,
    };
  }

  parsePermissionPromptCancel(raw: any): string | null {
    if (!raw || raw.type !== 'control_cancel_request') return null;
    return typeof raw.request_id === 'string' && raw.request_id ? raw.request_id : null;
  }

  rejectUnsupportedControlRequest(raw: any): string | null {
    if (!raw || raw.type !== 'control_request' || raw.request?.subtype === 'can_use_tool') return null;
    if (typeof raw.request_id !== 'string' || !raw.request_id) return null;
    return JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: raw.request_id,
        error: `AWB agent-manager does not handle control requests of type "${String(raw.request?.subtype || '')}"`,
      },
    });
  }

  formatPermissionAnswer(prompt: PermissionPrompt, answer: PermissionAnswer): string | null {
    const toolUseID = typeof prompt.raw?.request?.tool_use_id === 'string' ? prompt.raw.request.tool_use_id : undefined;
    const response = answer.allow
      ? {
          behavior: 'allow',
          updatedInput: prompt.input ?? {},
          // 제안된 규칙을 이 세션에서만 기억시킨다 — `localSettings` 등으로 저장하면 저장소 파일
          // (.claude/settings.local.json)을 바꾸게 된다. 세션이 끝나면 함께 사라진다.
          ...(answer.rememberForSession && prompt.suggestions.length
            ? {
                updatedPermissions: prompt.suggestions
                  .filter((sug) => sug && typeof sug === 'object')
                  .map((sug) => ({ ...(sug as Record<string, unknown>), destination: 'session' })),
              }
            : {}),
          ...(toolUseID ? { toolUseID } : {}),
        }
      : {
          behavior: 'deny',
          message: answer.message || 'Denied.',
          ...(toolUseID ? { toolUseID } : {}),
        };
    return JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: prompt.requestId, response },
    });
  }

  /**
   * 위의 `permissionArgs()` 는 `trusted` 등급에 `--dangerously-skip-permissions`
   * 를 붙이는데, 이 플래그는 대화형 trust 대화상자까지 우회한다 — Claude Code
   * 는 "this account has not been trusted" 경고만 찍고 그대로 진행한다
   * (ticket b2e88390 실측: 그 경고를 달고도 44턴을 완주했다). 다른 등급은
   * 대신 `--permission-mode` 를 내보내므로 대화상자가 load-bearing 이 되고,
   * 비대화형 spawn 은 그걸 만족시킬 방법이 없어 멈추거나 실패한다.
   *
   * ticket 5851e435 — 두 조건을 **모두** 만족할 때만 게이트를 건다:
   *   (a) 보드/계정 harness 가 명시적으로 비-bypass 모드를 요구했다
   *       (= 운영자가 사람의 trust 승인을 원한다는 ticket 48aeab6e 의 계약),
   *   (b) 그 위의 Agent trust 가 그 요구를 `trusted` 로 뒤집지 않았다.
   * 따라서 `trusted` 에이전트는 harness 값과 무관하게 절대 이 게이트에 걸리지
   * 않고(이 티켓의 핵심 수정), 반대로 harness 를 건드린 적 없는 보드에서
   * Agent trust 만으로 등급이 내려간 경우에도 게이트가 새로 생기지 않는다 —
   * 폴더 trust 는 도구 권한과 별개의 축이기 때문이다.
   *
   * 참고: 예전 구현은 미인식 harness 값(예: `future-mode`)에 대해 true 를
   * 냈지만 `permissionArgs()` 는 같은 값에 스킵 플래그를 붙였다. 즉 "둘이
   * 절대 어긋나지 않는다"던 원래 주석과 달리 실제로 어긋나 있었다. 이제
   * 양쪽 모두 harnessModeTier() 하나를 통해 판단하므로 구조적으로 일치한다.
   */
  requiresWorkspaceTrust(policy?: EffectivePermissionPolicy | null): boolean {
    const effective = permissionPolicyOrDefault(policy);
    return effective.harnessTier !== 'trusted' && effective.tier !== 'trusted';
  }

  /**
   * Read `<cliHomeDir>/.claude.json` → `projects[cwd].hasTrustDialogAccepted`
   * — the exact file/key Claude Code's own stderr names as the non-interactive
   * fix (`Run Claude Code interactively here once and accept the trust
   * dialog, or set projects["<cwd>"].hasTrustDialogAccepted: true in
   * <cli-home>/.claude.json`).
   *
   * ENOENT is a CONFIDENT negative: no config file means the CLI has never
   * recorded a trust decision for anything in this cli-home, so `cwd` is
   * certainly not trusted. Any other read/parse failure is ambiguous and
   * returns null (fail open), matching readCredentialMeta's own contract.
   */
  async readTrustMeta(cliHomeDir: string, cwd: string): Promise<CliTrustMeta | null> {
    const path = join(cliHomeDir, '.claude.json');
    let raw: string;
    try {
      raw = await fsp.readFile(path, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return { trusted: false };
      return null;
    }
    let parsed: any = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const entry = parsed?.projects?.[cwd];
    return { trusted: entry?.hasTrustDialogAccepted === true };
  }

  /**
   * `<cliHomeDir>/.claude.json`의 `projects[cwd].hasTrustDialogAccepted`를
   * 멱등하게 `true`로 설정한다(ticket 152e3606) — 근거는
   * {@link CliAdapter.ensureWorkspaceTrust} 참고. 파일의 다른 모든 키(onboarding
   * 상태, 다른 project들, MCP 설정 등)는 그대로 보존하며, 이 boolean 하나만
   * 추가하거나 뒤집는다.
   *
   * 파일이 없으면 새로 만든다(ENOENT는 readTrustMeta와 마찬가지로 "아직 보존할
   * 게 없다"는 확실한 신호). 파일은 있지만 손상된 경우엔 손대지 않고 시딩 자체를
   * 조용히 건너뛴다 — 파싱 불가능한 파일이 원래 어떤 모양이어야 했는지 알 수
   * 없으므로, 덮어쓰면 이 함수가 건드릴 이유가 없는 실제 CLI 상태(onboarding
   * 플래그, 다른 project들의 trust, MCP 서버 항목)를 파괴할 위험이 있다.
   * read-modify-write 전체가 cliHomeDir별 락 안에서 돌아가므로, 같은 에이전트의
   * 다른 cwd를 시딩하는 동시 호출이 이 쓰기를 절대 덮어쓸 수 없다.
   */
  async ensureWorkspaceTrust(cliHomeDir: string, cwd: string): Promise<void> {
    await withTrustSeedLock(cliHomeDir, async () => {
      const path = join(cliHomeDir, '.claude.json');
      let parsed: any = {};
      try {
        const raw = await fsp.readFile(path, 'utf8');
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') throw err;
        parsed = {};
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
      if (!parsed.projects || typeof parsed.projects !== 'object' || Array.isArray(parsed.projects)) {
        parsed.projects = {};
      }
      const existing = parsed.projects[cwd];
      const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
      if (entry.hasTrustDialogAccepted === true) return;
      entry.hasTrustDialogAccepted = true;
      parsed.projects[cwd] = entry;
      // 원자적 교체(ticket 152e3606 리뷰 반영): 같은 디렉터리에 임시 파일을
      // 쓴 뒤 rename한다 — 실제 Claude CLI 프로세스도 이 파일을 자체적으로
      // 갱신할 수 있는데, in-place truncate 쓰기(`writeFile(path, ...)`)는
      // CLI의 쓰기와 겹치면 최소한 손상되거나 잘린 JSON을 읽는 리더를 만들
      // 수 있다. 같은 파일시스템 내 rename은 POSIX/Windows 모두 원자적이라
      // 어떤 리더도 완전한 이전 내용이나 완전한 새 내용만 보게 된다 — "부분
      // JSON 노출"은 이걸로 막힌다. 단, 이 in-process 뮤텍스 + rename
      // 조합으로도 진짜 lost-update까지는 못 막는다: 우리가 파일을 읽은
      // 시점과 rename하는 시점 사이에 CLI 프로세스가 같은 파일에 자체
      // 쓰기를 끼워넣으면 그 변경은 이 rename에 덮여 유실될 수 있다(진짜
      // 방지엔 flock류 OS 레벨 파일 락이 필요한데 이 용도엔 과하고 Node
      // 표준 fs만으로는 이식성 있게 구현하기도 어렵다). 이 함수는 매
      // 디스패치마다 멱등하게 재호출되므로, 그런 드문 lost-update는 다음
      // 호출에서 스스로 복구된다 — 그래서 별도 재시도 로직을 두지 않았다.
      const tmpPath = join(cliHomeDir, `.claude.json.tmp-${process.pid}`);
      try {
        await fsp.writeFile(tmpPath, JSON.stringify(parsed, null, 2), 'utf8');
        await fsp.rename(tmpPath, path);
      } catch (err) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw err;
      }
    });
  }

  async prepareCliHome(
    cliHomeDir: string,
    credential?: AdapterCredential | null,
    mcp?: AdapterMcpContext | null,
  ): Promise<{ extraEnv: Record<string, string> }> {
    // Always start from a clean slate so a switch between
    // operator-default → subscription → api_key takes effect on the
    // next spawn (the previous mode's file would otherwise win).
    const dst = join(cliHomeDir, '.credentials.json');
    try {
      await fsp.unlink(dst);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }

    let extraEnv: Record<string, string> = {};

    if (credential && credential.provider === 'claude_subscription') {
      // Operator pasted the literal `.credentials.json` content into the
      // AWB UI; replay it verbatim. Mode 0600 because OAuth tokens are
      // bearer credentials at rest.
      const body = credential.fields?.credentials_json ?? '';
      if (body) {
        await fsp.writeFile(dst, body, { mode: 0o600 });
      }
    } else if (credential && credential.provider === 'claude_oauth_token') {
      // `claude setup-token` output — a non-rotating, ~1-year OAuth token
      // (sk-ant-oat...). Injected as CLAUDE_CODE_OAUTH_TOKEN, which the CLI
      // honors directly (auth precedence #5) WITHOUT touching the rotating
      // .credentials.json (#6) — so a single shared token registered once in
      // AWB feeds every agent-manager with no per-machine daily re-login. The
      // stale-file unlink above guarantees no .credentials.json lingers, and
      // the operator-auth strip (authEnvKeys: ANTHROPIC_API_KEY/_AUTH_TOKEN,
      // both higher precedence) runs whenever a credential is set, so the
      // OAuth token is never shadowed. Don't add CLAUDE_CODE_OAUTH_TOKEN to
      // authEnvKeys — it's the key we inject, not an operator override.
      const token = credential.fields?.oauth_token ?? '';
      if (token) extraEnv = { CLAUDE_CODE_OAUTH_TOKEN: token };
    } else if (credential && credential.provider === 'claude_api_key') {
      // ANTHROPIC_API_KEY overrides the credentials.json path inside the
      // claude CLI; skipping the operator-HOME symlink keeps the env-var
      // path unambiguous so an operator-side `claude login` change can't
      // accidentally take precedence.
      const apiKey = credential.fields?.api_key ?? '';
      if (apiKey) extraEnv = { ANTHROPIC_API_KEY: apiKey };
    } else {
      // No per-agent credential — fall back to the operator's main HOME
      // (legacy behaviour). Source resolution mirrors constants.ts:
      // $CLAUDE_CONFIG_DIR if the operator has redirected the manager's
      // main claude home, else ~/.claude. Skip silently when the source
      // doesn't exist — the operator simply hasn't `claude login`-ed yet,
      // and claude itself will surface a clearer "not authenticated" error.
      const mainHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
      const src = join(mainHome, '.credentials.json');
      try {
        await fsp.access(src);
        try {
          await fsp.symlink(src, dst);
        } catch (err: any) {
          // Windows CreateSymbolicLink requires admin or Developer Mode;
          // without that privilege fs.symlink fails with EPERM. Fall back
          // to a plain copy — this hook reruns on every spawn, so the
          // operator's next `claude login` propagates on the next restart.
          if (err?.code === 'EPERM' || err?.code === 'EACCES') {
            await fsp.copyFile(src, dst);
          } else {
            throw err;
          }
        }
      } catch {
        /* operator hasn't logged in yet — claude will surface the error */
      }
    }

    if (mcp?.url) {
      await this.#writeSessionMcp(cliHomeDir, mcp);
    }

    return { extraEnv };
  }

  /**
   * Writes AWB MCP server config into `<cliHomeDir>/settings.json` so
   * Claude Code picks it up automatically as user-level MCP without needing
   * a per-session `--mcp-config` flag. Called only when an explicit
   * `AdapterMcpContext` is provided (i.e. managed sessions, not the
   * operator-HOME fallback path where we must not touch the main home).
   */
  async #writeSessionMcp(cliHomeDir: string, mcp: AdapterMcpContext): Promise<void> {
    const settingsPath = join(cliHomeDir, 'settings.json');
    let settings: Record<string, unknown> = {};
    try {
      const raw = await fsp.readFile(settingsPath, 'utf8');
      settings = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* file absent or unparseable — start fresh */
    }
    const mcpUrl = `${mcp.url.replace(/\/$/, '')}/mcp`;
    settings.mcpServers = {
      ...((settings.mcpServers as Record<string, unknown> | undefined) ?? {}),
      awb: {
        type: 'http',
        url: mcpUrl,
        headers: {
          Authorization: `Bearer ${mcp.apiKey}`,
          'X-AWB-Client-Type': 'agent-session',
        },
      },
    };
    await fsp.writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  }
}
