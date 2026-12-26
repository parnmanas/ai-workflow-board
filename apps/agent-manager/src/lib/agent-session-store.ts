// Agent Session(CLI 직접 세션) — 이 장비의 CLI 세션 저장소 리더.
//
// AWB 는 세션 전문을 저장하지 않는다. 각 CLI 가 자기 홈에 갖고 있는 기록(Claude Code 는
// `$CLAUDE_CONFIG_DIR/projects/<cwd>/<id>.jsonl`, Codex 는 `$CODEX_HOME/sessions/…/rollout-*.jsonl`,
// opencode 는 SQLite)을 읽어 (1) 목록(제목·cwd·최근 활동) 과 (2) 트랜스크립트 이벤트를
// 만든다. 이벤트 모양은 라이브 스트림(agent-session-runner)과 같다 — UI 는 둘을 구분하지 않는다.
//
// CLI 별 읽기 규칙은 이 파일에 없다: `clis/<id>/sessions.ts` 의 `CliSessionStoreDriver` 가
// 열거·파싱을 맡고, 여기서는 (a) 드라이버를 레지스트리로 찾아 호출하고 (b) AWB 가 만든 세션
// 인덱스(`$AWB_AGENT_MANAGER_HOME/agent-sessions.json`)와 병합하며 (c) 이벤트 번호 매기기·
// 바이트 상한·생략 안내처럼 CLI 와 무관한 마무리를 **한 곳에서만** 한다 — CLI 별 파서가
// 각자 자르면 한 갈래만 빠뜨려도(실제로 codex 의 배열형 tool 출력이 그랬다) 응답 전체가
// 서버 상한을 넘어 버려진다.
//
// 스토어 드라이버가 없는 CLI(hermes)는 AWB 화면에서 만든 세션만 인덱스로 기억한다.

import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import crossSpawn from 'cross-spawn';

import {
  fitHistoryBytes,
  type HistoryEvent,
  isRecord,
  SESSION_ID_RE,
} from './agent-session-history.js';
import type { CliAsyncQuestion, CliNativeToolEvent, CliSessionInfoRead, CliSessionRecordSettings, CliSessionStoreContext, CliSessionStoreDriver, CliSessionWatcher } from './clis/cli-module.js';
import type { SessionUsage } from './session-usage.js';
import type { SessionUsageLimits } from './session-usage-limits.js';
import { TranscriptPages, type TranscriptPage } from './transcript-pages.js';
import { cliSessions } from './clis/index.js';
import { AGENT_MANAGER_HOME } from './constants.js';

// 스캐너와 테스트가 함께 쓰는 헬퍼는 leaf(agent-session-history.ts)에 있고 여기서 다시 내보낸다.
export { boundHistoryPayload, fitHistoryBytes, type HistoryEvent } from './agent-session-history.js';
export { claudeToolKind } from './clis/claude/sessions.js';
export { resolveClaudeHome } from './clis/claude/index.js';
export { resolveCodexHome } from './clis/codex/index.js';

export interface SessionSummary {
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  created_at: string | null;
  updated_at: string;
  source: 'cli' | 'awb';
  size_bytes?: number;
  /**
   * 지금 이 세션의 모델 컨텍스트가 담고 있는 토큰 수 — 가장 최근 모델 호출 하나의 입력 쪽(캐시 포함).
   * `list` 는 드라이버가 요약마다 싣고 `info` 는 `readContextTokens` 로 읽어 싣는다. 모르면 없다(0 이 아니다).
   * 서버 `AgentSessionSummary.context_tokens` 와 같은 칸이다(공동 contract).
   */
  context_tokens?: number;
}

export interface HistoryResult {
  session: SessionSummary | null;
  events: HistoryEvent[];
  truncated: boolean;
  /**
   * 창 밖으로 생략한 이벤트 수(맨 앞 안내 줄에 적힌 수). 응답에 싣지 않는다 — 다시 접을 때 쓴다.
   * null = 생략했지만 몇 건인지 모른다(큰 기록은 앞을 읽지 않는다).
   */
  omitted: number | null;
}

/** 기록 한 페이지 — `next_before` 를 다시 주면 그 앞을 이어 읽는다. null 이면 처음까지 읽었다. */
export interface HistoryPage extends HistoryResult {
  next_before: string | null;
}

export interface AwbSessionIndexEntry {
  /** Codex assigns a thread before persisting a rollout. Only a positively
   * identified, never-prompted AWB thread may be replaced on failed load. */
  codex_unprompted?: true;
  codex_thread_id?: string;
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface AgentSessionStoreOptions {
  /** CLI id → 운영자 홈 override(테스트). 생략하면 모듈의 `operatorHome(env)`. */
  homes?: Record<string, string>;
  /** @deprecated `homes.claude` — 옛 테스트 seam. */
  claudeHome?: string;
  /** @deprecated `homes.codex` — 옛 테스트 seam. */
  codexHome?: string;
  /** 외부 명령 실행기(기본: execFile). 스캐너가 CLI 자신의 도구를 부를 때 쓴다
   *  (opencode `db`). 테스트가 실제 CLI 없이 매핑을 검증할 수 있도록 주입 가능하게 둔다. */
  exec?: (bin: string, args: string[]) => Promise<string>;
  /** 대용량 stdout 을 temp 파일로 받아오는 실행기(기본: spawn + 파일 리다이렉트).
   *  `exec`/`opencodeQuery` 가 주입되면(테스트) 그쪽에 위임하고, 생략 시에만 실제
   *  파일 경로를 탄다 — 기존 테스트는 pipe 그대로 hermetic 하게 돈다. */
  runToFile?: (bin: string, args: string[]) => Promise<string>;
  /** @deprecated `exec` — opencode `db <sql>` 만 가로채던 옛 테스트 seam. */
  opencodeQuery?: (sql: string) => Promise<string>;
  indexPath?: string;
  listLimit?: number;
  historyEventLimit?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_HISTORY_LIMIT = 4000;
/** 외부 명령 상한. 목록 한 번이 세션 화면을 오래 붙잡지 않게 한다. */
const EXTERNAL_COMMAND_TIMEOUT_MS = 10_000;
/**
 * 기록 응답 본문의 바이트 상한(가장 최근 것부터 채운다). 서버 상한(10MB)보다 넉넉히 낮게 잡아
 * base64·헤더 같은 부대 비용을 감안한다. 개별 이벤트를 아무리 잘라도 수천 건이 쌓이면 넘을 수
 * 있으므로 마지막 방어선으로 둔다.
 */
const HISTORY_BODY_MAX_BYTES = 6 * 1024 * 1024;

/**
 * 이벤트 창을 바이트 상한에 맞춘다 — 오래된 것부터 버리고, 앞서 버린 것(`omittedBefore`)과 합쳐 맨 앞에
 * 생략 안내를 한 줄 단다. 처음 읽을 때(`readHistory`)와 더 작게 다시 접을 때(`refitHistory`)가 같은 규칙을 쓴다.
 */
function fitHistoryWindow(
  sessionId: string,
  events: HistoryEvent[],
  omittedBefore: number | null,
  maxBytes: number,
): Pick<HistoryResult, 'events' | 'truncated' | 'omitted'> {
  const kept = fitHistoryBytes<HistoryEvent>(events, maxBytes);
  const omitted = omittedBefore === null ? null : omittedBefore + (events.length - kept.length);
  if (omitted !== 0) {
    kept.unshift({
      id: `${sessionId}:truncated`, seq: 0, turn_id: '', type: 'system',
      payload: { text: omitted === null ? 'Earlier history omitted.' : `Earlier history omitted (${omitted} events).` },
      created_at: kept[0]?.created_at ?? new Date().toISOString(),
    });
  }
  return { events: kept, truncated: omitted !== 0, omitted };
}

/**
 * 이미 읽은 기록을 더 작은 바이트 상한으로 다시 접는다(최근 것을 지킨다). 응답이 서버나 그 앞의 프록시에서
 * 413 으로 거절됐을 때 쓴다 — 기록 파일(수십~수백 MB)을 다시 파싱하지 않는다.
 */
export function refitHistory(history: HistoryResult, maxBytes: number): HistoryResult {
  if (!history.session) return history;
  const body = history.omitted !== 0 ? history.events.slice(1) : history.events;
  return { ...history, ...fitHistoryWindow(history.session.session_id, body, history.omitted, maxBytes) };
}

const PAGE_MIN_BYTES = 16 * 1024;
const PAGE_MAX_BYTES = 256 * 1024;
const PAGE_DEFAULT_BYTES = 128 * 1024;

function pageBytes(requested: number | undefined): number {
  return Number.isFinite(requested) ? Math.max(PAGE_MIN_BYTES, Math.min(PAGE_MAX_BYTES, requested!)) : PAGE_DEFAULT_BYTES;
}

/** Page backwards by stable native event id, so appending a turn does not shift the cursor. */
export function pageHistory(history: HistoryResult, before?: string, maxBytes?: number): HistoryPage {
  const end = before ? history.events.findIndex((event) => event.id === before) : history.events.length;
  if (end < 0) {
    throw Object.assign(new Error('This history page is no longer available. Reload the session to read the latest history.'), { code: 'history_cursor_expired' });
  }
  const candidates = history.events.slice(0, end);
  const events = fitHistoryBytes(candidates, pageBytes(maxBytes));
  return { ...history, events, next_before: events.length < candidates.length ? events[0].id : null };
}

/**
 * 이미 읽은 페이지를 더 작게 줄인다 — 응답이 거절되거나 전송이 끊겨 다시 보낼 때 쓴다(기록을 다시 읽지 않는다).
 * 최근 것을 지키고, 떨어진 앞부분은 다음 페이지가 잇는다.
 */
export function shrinkHistoryPage(page: HistoryPage, maxBytes: number): HistoryPage {
  // 최신 페이지 끝의 사용 한도 행은 기록의 자리가 아니라 커서가 될 수 없다 — 대화만 줄인다.
  const rows = page.events.filter((e) => e.type !== 'usage_limits');
  const kept = fitHistoryBytes(rows, pageBytes(maxBytes));
  return kept.length < rows.length
    ? { ...page, events: [...kept, ...page.events.filter((e) => e.type === 'usage_limits')], next_before: kept[0].id }
    : page;
}

/** `defaultExec` 출력 상한 — 예전 execFile `maxBuffer` 와 같은 값이다. */
const EXEC_MAX_BUFFER = 8 * 1024 * 1024;

async function defaultExec(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    // cross-spawn 으로 띄운다 — Windows npm shim(`.cmd`, sibling `.exe` 없음)도
    // 뜬다. bare execFile/spawn 은 CreateProcess 직접 호출이라 `.cmd` 에서
    // ENOENT 가 나고, 그 실패는 스캐너가 조용히 빈 결과로 접는다(ralf 의 opencode
    // 기록이 통째로 비던 원인 — Linux 호스트는 진짜 바이너리라 멀쩡했다).
    const child = crossSpawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let size = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      reject(err);
    };
    const timer = setTimeout(() => {
      fail(Object.assign(
        new Error(`timed out after ${EXTERNAL_COMMAND_TIMEOUT_MS}ms: ${bin} ${args[0] ?? ''}`),
        { code: 'ETIMEDOUT' },
      ));
    }, EXTERNAL_COMMAND_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > EXEC_MAX_BUFFER) {
        fail(Object.assign(new Error(`output exceeded cap: ${bin} ${args[0] ?? ''}`), { code: 'EMAXBUFFER' }));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on('error', (err) => fail(err));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(Object.assign(new Error(`${bin} exited ${code}: ${stderr.slice(0, 500)}`), { code: 'EEXIT' }));
    });
  });
}

/**
 * stdout 을 temp 파일로 받아오는 외부 명령 실행기. `opencode db` 는 출력이 파이프
 * 버퍼(64KB)를 넘기면 플러시를 기다리지 않고 종료해 잘린 JSON 을 내놓고 exit 0 으로
 * 끝나므로(1.18.32 실측) pipe 캡처(execFile)로는 큰 세션의 기록을 절대 온전히 읽을
 * 수 없다 — 파일 리다이렉트는 항상 온전하다. 기록처럼 크기가 커질 수 있는 조회는
 * 이쪽을 쓴다. 세션 프롬프트가 들어 있어 0o600 으로 만들고 finally 에서 지운다.
 */
async function defaultRunToFile(bin: string, args: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'awb-opencode-db-'));
  const outPath = join(dir, 'out.json');
  const fh = await open(outPath, 'w', 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      // cross-spawn — `defaultExec` 와 같은 이유(Windows `.cmd` shim).
      const child = crossSpawn(bin, args, { stdio: ['ignore', fh.fd, 'pipe'], windowsHide: true });
      let stderr = '';
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(Object.assign(
          new Error(`timed out after ${EXTERNAL_COMMAND_TIMEOUT_MS}ms: ${bin} ${args[0] ?? ''}`),
          { code: 'ETIMEDOUT' },
        ));
      }, EXTERNAL_COMMAND_TIMEOUT_MS);
      timer.unref?.();
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(Object.assign(new Error(`${bin} exited ${code}: ${stderr.slice(0, 500)}`), { code: 'EEXIT' }));
      });
    });
    return await readFile(outPath, 'utf8');
  } finally {
    await fh.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

export class AgentSessionStore {
  #indexWrites: Promise<void> = Promise.resolve();
  readonly #pages = new TranscriptPages();
  readonly indexPath: string;
  readonly #homes: Record<string, string>;
  readonly #env: NodeJS.ProcessEnv;
  readonly #listLimit: number;
  readonly #historyLimit: number;
  readonly #exec: (bin: string, args: string[]) => Promise<string>;
  readonly #runToFile: (bin: string, args: string[]) => Promise<string>;
  #imageSink: ((cli: string, sessionId: string, base64: string, from?: 'user' | 'agent') => Promise<{ ref: string; size: number } | null>) | null = null;

  constructor(options: AgentSessionStoreOptions = {}) {
    this.#env = options.env ?? process.env;
    this.#homes = { ...(options.homes ?? {}) };
    if (options.claudeHome) this.#homes.claude = options.claudeHome;
    if (options.codexHome) this.#homes.codex = options.codexHome;
    this.indexPath = options.indexPath ?? join(AGENT_MANAGER_HOME, 'agent-sessions.json');
    this.#listLimit = options.listLimit ?? DEFAULT_LIST_LIMIT;
    this.#historyLimit = options.historyEventLimit ?? DEFAULT_HISTORY_LIMIT;
    const opencodeQuery = options.opencodeQuery;
    this.#exec = options.exec
      ?? (opencodeQuery
        ? (bin, args) => (bin === 'opencode' && args[0] === 'db' ? opencodeQuery(args[1]) : defaultExec(bin, args))
        : defaultExec);
    // 테스트 seam(exec/opencodeQuery)이 있으면 둘 다 그 가짜를 탄다 — 기존 테스트가
    // hermetic 하게 그대로 돈다. 운영(주입 없음)에서만 실제 파일 경로를 탄다.
    const exec = this.#exec;
    this.#runToFile = options.runToFile ?? ((options.exec || opencodeQuery) ? exec : defaultRunToFile);
  }

  /** 기록 파서가 이미지를 보관할 통로(런너가 건다 — scratch 위치와 참조 규칙은 런너의 것이다). */
  setImageSink(sink: ((cli: string, sessionId: string, base64: string, from?: 'user' | 'agent') => Promise<{ ref: string; size: number } | null>) | null): void {
    this.#imageSink = sink;
  }

  /** @deprecated 테스트 호환 — `homes.claude`. */
  get claudeHome(): string {
    return this.#homeFor('claude');
  }

  /** @deprecated 테스트 호환 — `homes.codex`. */
  get codexHome(): string {
    return this.#homeFor('codex');
  }

  #homeFor(cli: string): string {
    return this.#homes[cli] ?? cliSessions(cli)?.operatorHome(this.#env) ?? '';
  }

  #driverFor(cli: string): { driver: CliSessionStoreDriver; ctx: CliSessionStoreContext } | null {
    const driver = cliSessions(cli)?.store;
    if (!driver) return null;
    return {
      driver,
      ctx: {
        home: this.#homeFor(cli),
        listLimit: this.#listLimit,
        historyLimit: this.#historyLimit,
        exec: this.#exec,
        runToFile: this.#runToFile,
        ...(this.#imageSink
          ? { storeImage: (sessionId: string, base64: string, from?: 'user' | 'agent') => this.#imageSink!(cli, sessionId, base64, from) }
          : {}),
      },
    };
  }

  /** Keep the AWB address stable when Codex replaced an empty, unpersisted thread.
   * A mapped native id must never also be addressable as a second AWB session. */
  async nativeSessionId(cli: string, sessionId: string, index?: AwbSessionIndexEntry[]): Promise<string> {
    if (cli !== 'codex') return sessionId;
    const rows = index ?? await this.#readIndex();
    if (rows.some(r => r.cli === cli && r.codex_thread_id === sessionId)) {
      throw Object.assign(new Error('Use the original AWB session address.'), { code: 'not_found' });
    }
    const id = rows.find(r => r.cli === cli && r.session_id === sessionId)?.codex_thread_id;
    if (!id) return sessionId;
    if (!SESSION_ID_RE.test(id)) throw new Error('Invalid Codex thread ID');
    return id;
  }

  async canReplaceCodexThread(sessionId: string, threadId: string): Promise<boolean> {
    const row = (await this.#readIndex()).find(r => r.cli === 'codex' && r.session_id === sessionId);
    return row?.codex_unprompted === true && (row.codex_thread_id ?? sessionId) === threadId
      && !(await this.findSessionFile('codex', sessionId));
  }

  async replaceCodexThread(sessionId: string, previous: string, next: string) {
    if (!next || !SESSION_ID_RE.test(next)) throw new Error('Missing replacement thread ID');
    await this.#updateIndex(rows => {
      const row = rows.find(r => r.cli === 'codex' && r.session_id === sessionId);
      if (!row?.codex_unprompted || (row.codex_thread_id ?? sessionId) !== previous ||
          rows.some(r => r !== row && r.cli === 'codex' && (r.session_id === next || r.codex_thread_id === next))) {
        throw new Error('Codex thread changed during restart');
      }
      if (next !== sessionId) row.codex_thread_id = next;
      else delete row.codex_thread_id;
      row.updated_at = new Date().toISOString();
      return true;
    });
  }

  /** Clear the marker durably before the first possible prompt, even if the CLI then crashes. */
  async markCodexPrompted(sessionId: string, threadId: string) {
    await this.#updateIndex(rows => {
      const row = rows.find(r => r.cli === 'codex' && r.session_id === sessionId);
      if (!row && sessionId === threadId) return false;
      if (!row || (row.codex_thread_id ?? sessionId) !== threadId) throw new Error('Codex thread binding unavailable');
      if (!row.codex_unprompted) return false;
      delete row.codex_unprompted;
      return true;
    });
  }

  // ─── 목록 ───────────────────────────────────────────────────────────────

  async listSessions(cli: string): Promise<SessionSummary[]> {
    const index = await this.#readIndex();
    const indexed = index.filter((e) => e.cli === cli);
    const bound = this.#driverFor(cli);
    let scanned: SessionSummary[] = [];
    if (bound) {
      try {
        scanned = await bound.driver.listSessions(bound.ctx);
      } catch {
        // 드라이버 계약상 throw 하지 않지만, 한 CLI 의 스캔 실패가 목록 전체를 막지는 않게 한다.
        scanned = [];
      }
    }
    const byId = new Map<string, SessionSummary>();
    const addresses = new Map(indexed.filter(e => cli === 'codex' && e.codex_thread_id).map(e => [e.codex_thread_id, e.session_id]));
    for (const s of scanned) {
      const id = addresses.get(s.session_id) ?? s.session_id;
      byId.set(id, { ...s, session_id: id });
    }
    for (const e of indexed) {
      const existing = byId.get(e.session_id);
      if (existing) {
        // AWB 가 만든 세션: 인덱스의 제목이 파일의 첫 프롬프트보다 낫다(사용자 지정).
        byId.set(e.session_id, { ...existing, source: 'awb', title: e.title || existing.title,
          updated_at: Date.parse(e.updated_at) > Date.parse(existing.updated_at) ? e.updated_at : existing.updated_at });
      } else {
        byId.set(e.session_id, {
          cli, session_id: e.session_id, cwd: e.cwd, title: e.title,
          created_at: e.created_at, updated_at: e.updated_at, source: 'awb',
        });
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, this.#listLimit);
  }

  // ─── 파일 찾기 ──────────────────────────────────────────────────────────

  async findSessionFile(cli: string, sessionId: string): Promise<string | null> {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const bound = this.#driverFor(cli);
    if (!bound?.driver.findSessionFile) return null;
    return bound.driver.findSessionFile(bound.ctx, await this.nativeSessionId(cli, sessionId));
  }

  async watchNativeEvents(cli: string, sessionId: string, receive: (question: CliAsyncQuestion) => void, tool: (event: CliNativeToolEvent) => void) {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const bound = this.#driverFor(cli);
    return bound?.driver.watchNativeEvents?.(bound.ctx, await this.nativeSessionId(cli, sessionId), receive, tool) ?? null;
  }

  /** Latest native quota only, without loading the transcript or starting a process. */
  async readLatestUsageLimits(cli: string, sessionId: string): Promise<SessionUsageLimits[]> {
    if (!SESSION_ID_RE.test(sessionId)) return [];
    const bound = this.#driverFor(cli);
    if (!bound?.driver.readLatestUsageLimits) return [];
    return bound.driver.readLatestUsageLimits(bound.ctx, await this.nativeSessionId(cli, sessionId));
  }

  /** Quota collection never starts a CLI or makes a provider request. */
  async watchUsageLimits(cli: string, sessionId: string, receive: (limits: SessionUsageLimits) => void): Promise<CliSessionWatcher | null> {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const bound = this.#driverFor(cli);
    const read = bound?.driver.readLatestUsageLimits;
    if (!bound || !read) return null;
    const nativeId = await this.nativeSessionId(cli, sessionId);
    let closed = false;
    let inFlight: Promise<void> | null = null;
    const seen = new Map<string, string>();
    const poll = (): Promise<void> => {
      if (closed) return Promise.resolve();
      if (inFlight) return inFlight;
      inFlight = read(bound.ctx, nativeId).then((snapshots) => {
        if (closed) return;
        for (const limits of snapshots) {
          const fingerprint = JSON.stringify(limits);
          if (seen.get(limits.limit_id) === fingerprint) continue;
          seen.set(limits.limit_id, fingerprint);
          if (seen.size > 8) seen.delete(seen.keys().next().value!);
          receive(limits);
        }
      }).catch(() => undefined).finally(() => { inFlight = null; });
      return inFlight;
    };
    const timer = setInterval(() => { void poll(); }, 30_000);
    timer.unref();
    await poll();
    return { poll, close: () => { closed = true; clearInterval(timer); } };
  }

  /**
   * 이 세션에서 마지막으로 기록된 토큰 사용량. 라이브 턴이 끝났는데 ACP 어댑터가
   * usage 를 주지 않은 경우의 메꿈용이다 — CLI 자신의 기록이 권위 있는 출처다.
   * 드라이버가 없거나(hermes) 못 읽으면 `null`.
   */
  async readLatestUsage(cli: string, sessionId: string): Promise<SessionUsage | null> {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const bound = this.#driverFor(cli);
    if (!bound?.driver.readLatestUsage) return null;
    try {
      return await bound.driver.readLatestUsage(bound.ctx, await this.nativeSessionId(cli, sessionId));
    } catch {
      return null;
    }
  }

  /**
   * 세션 하나의 지금 컨텍스트 크기(가장 최근 모델 호출의 입력 토큰, 캐시 포함) — `info` RPC 가 요약에 싣는다.
   * 목록은 드라이버가 요약마다 이미 실어 준다. `readSessionInfo` 에 넣지 않은 이유: 그쪽은 세션을 열 때마다
   * 부르는데(cwd·제목 복원) opencode 는 이 값 하나에 질의 프로세스가 하나 든다.
   * 드라이버가 없거나(hermes) 모르면 `undefined` — 0 을 지어내지 않는다.
   */
  async readContextTokens(cli: string, sessionId: string): Promise<number | undefined> {
    if (!SESSION_ID_RE.test(sessionId)) return undefined;
    const bound = this.#driverFor(cli);
    if (!bound?.driver.readContextTokens) return undefined;
    try {
      return (await bound.driver.readContextTokens(bound.ctx, await this.nativeSessionId(cli, sessionId))) ?? undefined;
    } catch {
      return undefined;
    }
  }

  // ─── 기록 ───────────────────────────────────────────────────────────────

  async readTurnFailure(cli: string, sessionId: string, startedAt: number): Promise<import('./session-failure.js').SessionFailureDetails | null> {
    if (!SESSION_ID_RE.test(sessionId) || !Number.isFinite(startedAt)) return null;
    const bound = this.#driverFor(cli);
    if (!bound?.driver.readTurnFailure) return null;
    try {
      return await bound.driver.readTurnFailure(bound.ctx, await this.nativeSessionId(cli, sessionId), startedAt);
    } catch {
      return null; // Diagnostics must never replace the original failure.
    }
  }

  /**
   * 세션 하나의 요약 + 기록에 남은 실행 설정(모델·effort·모드 …). 트랜스크립트를 만들지 않는다 —
   * MCP 가 세션을 고를 때 묻는 가벼운 조회다. 기록을 못 읽는 CLI 는 AWB 인덱스만으로 답하고 설정은 null.
   */
  async readSessionInfo(cli: string, sessionId: string): Promise<{ session: SessionSummary | null; settings: CliSessionRecordSettings | null }> {
    if (!SESSION_ID_RE.test(sessionId)) return { session: null, settings: null };
    const index = await this.#readIndex();
    const indexEntry = index.find((e) => e.cli === cli && e.session_id === sessionId) ?? null;
    const nativeId = await this.nativeSessionId(cli, sessionId, index);
    const fromIndex: SessionSummary | null = indexEntry
      ? { cli, session_id: sessionId, cwd: indexEntry.cwd, title: indexEntry.title, created_at: indexEntry.created_at, updated_at: indexEntry.updated_at, source: 'awb' }
      : null;
    const bound = this.#driverFor(cli);
    let read: CliSessionInfoRead | null = null;
    try {
      read = bound?.driver.readSessionInfo ? await bound.driver.readSessionInfo(bound.ctx, nativeId) : null;
    } catch {
      read = null;
    }
    if (!read) return { session: fromIndex, settings: null };
    return {
      // listSessions 와 같은 합치기 — AWB 가 만든 세션은 인덱스 제목(사용자 지정)이 이긴다.
      session: indexEntry
        ? { ...read.summary, session_id: sessionId, cli, source: 'awb', title: indexEntry.title || read.summary.title,
          updated_at: Date.parse(indexEntry.updated_at) > Date.parse(read.summary.updated_at) ? indexEntry.updated_at : read.summary.updated_at }
        : { ...read.summary, cli },
      settings: read.settings,
    };
  }

  /**
   * 기록 한 창 — 최근 `historyEventLimit` 건, 6MiB 까지. 페이지로 나누지 않는 요청(옛 서버)과 DB 기반 CLI 가 쓴다.
   * 화면은 `readHistoryPage` 를 쓴다.
   */
  async readHistory(cli: string, sessionId: string): Promise<HistoryResult> {
    const { indexEntry, nativeId, fromIndexOnly } = await this.#historyTarget(cli, sessionId);
    const bound = this.#historyDriver(cli, sessionId, nativeId);
    if (!bound) return fromIndexOnly;
    if (bound.driver.transcript) {
      const page = await this.#transcriptPage(bound, sessionId, nativeId, {}).catch(() => null);
      if (!page) return fromIndexOnly;
      return {
        session: this.#historySummary(cli, sessionId, indexEntry, page),
        ...fitHistoryWindow(sessionId, page.events, page.omitted, HISTORY_BODY_MAX_BYTES),
      };
    }
    let read;
    try {
      read = await bound.driver.readHistory?.(bound.ctx, nativeId, indexEntry) ?? null;
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'history_read_failed') throw err;
      read = null;
    }
    if (!read) return fromIndexOnly;

    // payload 크기 정리는 스캐너가 담는 시점에 이미 끝냈다(boundHistoryPayload). 여기서는
    // 절대 위치 번호와 응답 바이트 상한만 다룬다 — seq/id 는 절대 위치를 유지해 같은 세션을
    // 다시 읽어도 앞부분이 변하지 않는 한 같은 이벤트가 같은 id 를 갖는다.
    const { offset } = read;
    const events: HistoryEvent[] = read.events.map((e, i) => {
      const absolute = offset + i + 1;
      return { ...e, seq: absolute, id: e.id || `${sessionId}:${absolute}` };
    });
    // 생략분 = 창 앞의 것(offset) + 바이트 상한으로 떨어진 것. 스캐너가 화면에 안 그리는
    // 항목(opencode 의 step-start 등)을 건너뛰어도 그것을 "생략" 으로 세지 않는다.
    return {
      session: this.#historySummary(cli, sessionId, indexEntry, read),
      ...fitHistoryWindow(sessionId, events, offset, HISTORY_BODY_MAX_BYTES),
    };
  }

  /**
   * 기록 한 페이지(최신부터). `before` 는 앞 페이지의 `next_before` 이거나 받은 이벤트의 id 다. 파일 기반 CLI 는 그
   * 구간만 읽으므로 기록이 몇 GB 여도 걸리는 시간이 같다(`transcript-pages.ts`).
   */
  async readHistoryPage(cli: string, sessionId: string, opts: { before?: string; maxBytes?: number } = {}): Promise<HistoryPage> {
    const { indexEntry, nativeId, fromIndexOnly } = await this.#historyTarget(cli, sessionId);
    const bound = this.#historyDriver(cli, sessionId, nativeId);
    if (!bound?.driver.transcript) return pageHistory(await this.readHistory(cli, sessionId), opts.before, opts.maxBytes);
    let page: TranscriptPage | null;
    try {
      page = await this.#transcriptPage(bound, sessionId, nativeId, { before: opts.before, pageBytes: pageBytes(opts.maxBytes) });
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'history_cursor_expired') throw err;
      page = null;
    }
    if (!page) return { ...fromIndexOnly, next_before: null };
    return {
      session: this.#historySummary(cli, sessionId, indexEntry, page),
      events: page.events, truncated: false, omitted: 0, next_before: page.next_before,
    };
  }

  async #historyTarget(cli: string, sessionId: string): Promise<{ indexEntry: AwbSessionIndexEntry | null; nativeId: string; fromIndexOnly: HistoryResult }> {
    const index = await this.#readIndex();
    const indexEntry = index.find((e) => e.cli === cli && e.session_id === sessionId) ?? null;
    return {
      indexEntry,
      nativeId: await this.nativeSessionId(cli, sessionId, index),
      fromIndexOnly: {
        session: indexEntry
          ? { cli, session_id: sessionId, cwd: indexEntry.cwd, title: indexEntry.title, created_at: indexEntry.created_at, updated_at: indexEntry.updated_at, source: 'awb' }
          : null,
        events: [],
        truncated: false,
        omitted: 0,
      },
    };
  }

  /** 이 CLI 의 기록 드라이버. 이미지는 AWB 주소로 보관한다(codex 가 스레드를 바꿔 끼웠어도 화면은 원래 주소로 찾는다). */
  #historyDriver(cli: string, sessionId: string, nativeId: string): { driver: CliSessionStoreDriver; ctx: CliSessionStoreContext } | null {
    // id 는 파일명·SQL 에 그대로 박히므로 형식을 먼저 강제한다(따옴표·백슬래시가 낄 수 없는 집합).
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const bound = this.#driverFor(cli);
    const sink = bound?.ctx.storeImage;
    if (!bound || !sink || nativeId === sessionId) return bound;
    return { driver: bound.driver, ctx: { ...bound.ctx, storeImage: (_, image, from) => sink(sessionId, image, from) } };
  }

  /** 기록 파일이 없으면 null. */
  async #transcriptPage(
    bound: { driver: CliSessionStoreDriver; ctx: CliSessionStoreContext },
    sessionId: string,
    nativeId: string,
    page: { before?: string; pageBytes?: number },
  ): Promise<TranscriptPage | null> {
    const path = await bound.driver.findSessionFile?.(bound.ctx, nativeId);
    if (!path) return null;
    const { storeImage } = bound.ctx;
    return this.#pages.page({
      path,
      source: bound.driver.transcript!,
      sessionId,
      ...page,
      maxEvents: this.#historyLimit,
      windowBytes: HISTORY_BODY_MAX_BYTES,
      ...(storeImage ? { storeImage: (base64, from) => storeImage(nativeId, base64, from) } : {}),
    });
  }

  #historySummary(
    cli: string,
    sessionId: string,
    indexEntry: AwbSessionIndexEntry | null,
    read: { cwd: string; title: string; createdAt: string | null; updatedAt: string | null; sizeBytes?: number },
  ): SessionSummary {
    return {
      cli,
      session_id: sessionId,
      cwd: read.cwd || indexEntry?.cwd || '',
      title: indexEntry?.title || read.title,
      created_at: read.createdAt ?? indexEntry?.created_at ?? null,
      updated_at: read.updatedAt ?? indexEntry?.updated_at ?? new Date().toISOString(),
      source: indexEntry ? 'awb' : 'cli',
      ...(read.sizeBytes !== undefined ? { size_bytes: read.sizeBytes } : {}),
    };
  }

  // ─── AWB 가 만든 세션 인덱스 ──────────────────────────────────────────────

  async recordAwbSession(entry: { cli: string; session_id: string; cwd: string; title: string }): Promise<void> {
    await this.#updateIndex((index) => {
      const now = new Date().toISOString();
      const idx = index.findIndex((e) => e.cli === entry.cli && e.session_id === entry.session_id);
      if (idx === -1) {
        index.push({ ...entry, created_at: now, updated_at: now, ...(entry.cli === 'codex' ? { codex_unprompted: true } : {}) });
      } else {
        index[idx] = { ...index[idx], cwd: entry.cwd || index[idx].cwd, title: entry.title || index[idx].title, updated_at: now };
      }
      return true;
    });
  }

  async touchAwbSession(cli: string, sessionId: string, patch: { title?: string } = {}): Promise<void> {
    await this.#updateIndex((index) => {
      const idx = index.findIndex((e) => e.cli === cli && e.session_id === sessionId);
      if (idx === -1) return false;
      index[idx] = { ...index[idx], ...(patch.title ? { title: patch.title } : {}), updated_at: new Date().toISOString() };
      return true;
    });
  }

  /** Expiry must never replace a malformed or unreadable shared index with an empty one. */
  async cleanupIndex(): Promise<AwbSessionIndexEntry[]> {
    await this.#indexWrites;
    return this.#strictIndex();
  }

  async #strictIndex(): Promise<AwbSessionIndexEntry[]> {
    const raw = await readFile(this.indexPath, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return '{"sessions":[]}';
      throw err;
    });
    const { sessions } = JSON.parse(raw);
    if (!Array.isArray(sessions) || sessions.some(e => !e || typeof e.session_id !== 'string' || typeof e.cli !== 'string')) {
      throw new Error('Invalid manager session index');
    }
    return sessions;
  }

  /** Serialize with title and turn updates. Refuse to remove a session used since the scan. */
  changeCleanupIndex(entry: AwbSessionIndexEntry, restore: boolean): Promise<void> {
    const next = this.#indexWrites.then(async () => {
      const rows = await this.#strictIndex();
      const i = rows.findIndex(e => e.cli === entry.cli && e.session_id === entry.session_id);
      if (restore) {
        if (i >= 0) throw new Error('Session already exists');
        rows.push({ ...entry, updated_at: new Date().toISOString() });
      } else {
        if (i < 0 || rows[i].updated_at !== entry.updated_at) throw new Error('Session changed');
        rows.splice(i, 1);
      }
      await this.#writeIndex(rows, false);
    });
    this.#indexWrites = next.catch(() => undefined);
    return next;
  }

  /** Title notifications and turn completion can write concurrently, across sessions too. */
  #updateIndex(update: (index: AwbSessionIndexEntry[]) => boolean): Promise<void> {
    const next = this.#indexWrites.then(async () => {
      const index = await this.#readIndexFile();
      if (update(index)) await this.#writeIndex(index);
    });
    this.#indexWrites = next.catch(() => undefined);
    return next;
  }

  async #readIndex(): Promise<AwbSessionIndexEntry[]> {
    await this.#indexWrites;
    return this.#readIndexFile();
  }

  async #readIndexFile(): Promise<AwbSessionIndexEntry[]> {
    try {
      const raw = JSON.parse(await readFile(this.indexPath, 'utf8'));
      const list = Array.isArray(raw?.sessions) ? raw.sessions : [];
      return list.filter((e: any) => isRecord(e) && typeof e.cli === 'string' && typeof e.session_id === 'string');
    } catch {
      return [];
    }
  }

  async #writeIndex(entries: AwbSessionIndexEntry[], trim = true): Promise<void> {
    await mkdir(join(this.indexPath, '..'), { recursive: true });
    const temporary = `${this.indexPath}.${randomUUID()}.tmp`;
    try {
      // Losing a thread mapping would expose its rollout at a second address.
      const sessions = trim ? entries.filter((row, i) => i >= entries.length - 500 || row.codex_thread_id || row.codex_unprompted) : entries;
      await writeFile(temporary, JSON.stringify({ version: 1, sessions }, null, 2), { mode: 0o600 });
      await rename(temporary, this.indexPath);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
