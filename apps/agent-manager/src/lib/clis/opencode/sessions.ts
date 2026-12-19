import { operatorInstructionsEventPayload } from '../../operator-instructions.js';
// opencode 세션 기록 스캐너.
//
// opencode 는 파일이 아니라 SQLite(`~/.local/share/opencode/opencode.db`, WAL)에 세션을
// 넣는다. 그 파일을 직접 열지 않고 opencode 자신의 `opencode db <SQL> --format json` 으로
// 질의한다 — (1) 스키마가 opencode 것이고 (2) WAL 락을 그쪽이 관리하며 (3) agent-manager
// 에 sqlite 의존성을 새로 들이지 않아도 되기 때문이다.
//
// 단, 출력은 파이프가 아니라 temp 파일로 받는다(`ctx.runToFile`): `opencode db` 는 결과가
// 파이프 버퍼(64KB)를 넘기면 stdout 플러시를 기다리지 않고 종료해 잘린 JSON 을 내놓고도
// exit 0 으로 끝나고(1.18.32 실측), 잘린 JSON 은 파싱이 깨져 `[]` 로 접힌다. 일 좀 시킨
// 세션(기록 수십 KB 이상)의 history 가 통째로 비어 보이던 원인이 이것이다. 파일
// 리다이렉트는 같은 조건에서 항상 온전하다.
//
// 목록 열거는 실패 시 건너뛴다. 요청한 세션의 기록 조회 실패는 빈 기록으로 숨기지 않고
// RPC 오류로 전달한다 — 실제 빈 세션과 조회 실패를 구분해야 한다.

import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  boundHistoryPayload,
  HISTORY_EVENT_PAYLOAD_MAX_CHARS,
  type HistoryEvent,
  isRecord,
  isSyntheticPrompt,
  splitManagerPromptPrefix,
  parseJsonObject,
  toEpochMs,
} from '../../agent-session-history.js';
import { normalizeSessionUsage, sumTokens, usageEventPayload, type SessionUsage } from '../../session-usage.js';
import { sniffImageMime } from '../../session-local-image.js';
import { sessionFailureDetails } from '../../session-failure.js';
import type { CliSessionStoreContext, CliSessionStoreDriver, CliSessionSummary } from '../cli-module.js';

/**
 * history 이미지 상한 — 보관 통로(`storeImage` → scratch, 8MB)와 같다. 파일에서 읽을 때는
 * 상한+1 바이트만 읽어 큰 파일을 통째로 메모리에 올리지 않는다.
 */
const HISTORY_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

/** 미리보기로 그릴 수 있는 이미지 mime — 화면 파이프라인(`local_image` 등)과 같은 집합이다. */
function previewImageMime(mime: unknown): string | null {
  if (typeof mime !== 'string') return null;
  const m = mime.trim().toLowerCase();
  if (m === 'image/svg+xml') return null;
  return /^image\/(png|jpe?g|gif|webp|bmp|avif)$/.test(m) ? m : null;
}

/**
 * `file` 파트의 이미지 바이트를 base64 로 돌려준다. 붙여넣은 그림은 data URL 로 박혀 있고,
 * `@` 로 참조한 프로젝트 파일은 `file://`·절대·상대(세션 directory 기준) 경로다.
 * 이미지가 아니면(이름만 이미지인 텍스트 등) null — 매직 바이트까지 본다.
 */
async function readFilePartImage(url: string, mime: string, sessionDir: string): Promise<string | null> {
  const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(url.trim());
  if (dataMatch) return dataMatch[2].replace(/\s+/g, '');
  let path = '';
  if (/^file:/i.test(url)) {
    try {
      path = fileURLToPath(url);
    } catch {
      return null;
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    return null; // 원격 URL — 기록 스캔에서 가져오지 않는다.
  } else if (isAbsolute(url)) {
    path = url;
  } else {
    if (!sessionDir) return null;
    path = join(sessionDir, url);
  }
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(HISTORY_IMAGE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead === 0 || bytesRead > HISTORY_IMAGE_MAX_BYTES) return null;
    const bytes = buf.subarray(0, bytesRead);
    if (sniffImageMime(bytes.subarray(0, 16)) !== mime) return null;
    return bytes.toString('base64');
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * opencode `step-finish` part → 공용 계약. 모양은 `run --format json` 의 그것과 같다
 * (cli-adapters/opencode.ts 의 extractUsage 가 같은 키를 읽는다): `tokens.{input,
 * output, reasoning, cache:{read, write}}` + `cost`. `tokens.input` 은 캐시를
 * 제외한 값이라 그대로 넘긴다. `reasoning` 은 output 의 내역이다.
 */
export function opencodeUsageFromPart(part: Record<string, any> | null): SessionUsage | null {
  const tokens = part && isRecord(part.tokens) ? part.tokens : null;
  if (!tokens) return null;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  return normalizeSessionUsage({
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cachedReadTokens: cache.read,
    cacheWriteTokens: cache.write,
    reasoningTokens: tokens.reasoning,
    costUsd: part?.cost,
  });
}

/**
 * `tokens`(assistant 메시지와 `step-finish` 가 같은 모양이다) → 그 모델 호출이 **본** 컨텍스트 크기:
 * input + cache.read + cache.write. `tokens.input` 은 캐시를 뺀 값이라 하나만 보면 1,530 같은 수가 나온다
 * (실측: input 1,530 · cache.read 291,057).
 */
export function opencodeContextTokens(tokens: unknown): number | undefined {
  if (!isRecord(tokens)) return undefined;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  return sumTokens(tokens.input, cache.read, cache.write);
}

/**
 * 세션의 **가장 최근 모델 호출**을 고르는 부질의 — assistant 메시지 하나가 호출 하나이고 `data.tokens` 가 그 호출의
 * usage 다. 입력이 0 인 메시지(오류·중단으로 호출이 끝나지 않은 것)는 건너뛴다. `message` 의
 * (session_id, time_created, id) 인덱스를 뒤에서부터 타므로 세션마다 몇 행만 읽는다.
 */
function lastCallSql(sessionRef: string): string {
  const tokens = (path: string) => `COALESCE(json_extract(m.data, '$.tokens.${path}'), 0)`;
  return "SELECT json_object('tokens', json_extract(m.data, '$.tokens'), 'summary', json_extract(m.data, '$.summary')) "
    + `FROM message m WHERE m.session_id = ${sessionRef} AND json_extract(m.data, '$.role') = 'assistant' `
    + `AND ${tokens('input')} + ${tokens('cache.read')} + ${tokens('cache.write')} > 0 `
    + 'ORDER BY m.time_created DESC, m.id DESC LIMIT 1';
}

/**
 * `lastCallSql` 의 결과 → 지금 컨텍스트 크기. 압축 요약 호출(`summary: true`)의 입력은 압축 **전** 대화 전체라
 * (실측 548,062) 그 뒤에 답이 올 때까지는 모른다고 답한다.
 */
function contextTokensOfLastCall(value: unknown): number | undefined {
  const call = parseJsonObject(value);
  if (!call || call.summary === true || call.summary === 1) return undefined;
  return opencodeContextTokens(call.tokens);
}

async function query<T>(ctx: CliSessionStoreContext, sql: string, options: { history?: boolean; strict?: boolean } = {}): Promise<T[]> {
  // runToFile 우선 — 위 주석의 파이프 잘림 회피. 없는 옛 호출자(테스트)는 pipe 그대로.
  const run = ctx.runToFile ?? ctx.exec;
  try {
    const parsed = JSON.parse(await run('opencode', ['db', sql, '--format', 'json', '--log-level', 'ERROR']));
    if (!Array.isArray(parsed)) throw new Error('Database output was not a JSON array.');
    return parsed as T[];
  } catch (err: any) {
    if (options.history) {
      const reason = err?.code === 'ETIMEDOUT' ? 'database query timed out'
        : err instanceof SyntaxError ? 'database returned incomplete or invalid JSON'
        : err?.code === 'ENOENT' ? 'OpenCode executable was not found'
        : 'database query failed';
      throw Object.assign(new Error(`Unable to read OpenCode session history: ${reason}. Retry after checking OpenCode on the Runtime Host.`), { code: 'history_read_failed' });
    }
    if (options.strict) throw err;
    return [];
  }
}

/** Bound text before CLI serialization, not after downloading multi-megabyte tool metadata. */
function historyValue(path: string): string {
  const value = `json_extract(p.data, '${path}')`;
  return `CASE WHEN length(${value}) > ${HISTORY_EVENT_PAYLOAD_MAX_CHARS} `
    + `THEN substr(${value}, 1, ${HISTORY_EVENT_PAYLOAD_MAX_CHARS}) || char(10) || '[truncated for display]' ELSE ${value} END`;
}

function historyPartProjection(): string {
  return "CASE json_extract(p.data, '$.type') "
    + "WHEN 'tool' THEN json_object('type', 'tool', 'tool', json_extract(p.data, '$.tool'), "
    + "'callID', json_extract(p.data, '$.callID'), 'state', json_patch('{}', json_object("
    + "'status', json_extract(p.data, '$.state.status'), "
    + `'input', ${historyValue('$.state.input')}, 'output', ${historyValue('$.state.output')}))) `
    + "WHEN 'text' THEN json_object('type', 'text', " + `'text', ${historyValue('$.text')}) `
    + "WHEN 'reasoning' THEN json_object('type', 'reasoning', " + `'text', ${historyValue('$.text')}) `
    + "WHEN 'step-finish' THEN json_object('type', 'step-finish', 'tokens', json_extract(p.data, '$.tokens'), 'cost', json_extract(p.data, '$.cost')) "
    // Image bytes are needed by storeImage; keep the existing image path intact.
    + "WHEN 'file' THEN json_object('type', 'file', 'mime', json_extract(p.data, '$.mime'), 'url', json_extract(p.data, '$.url')) "
    + "ELSE json_object('type', json_extract(p.data, '$.type')) END";
}

export const opencodeSessionStore: CliSessionStoreDriver = {
  async readTurnFailure(ctx, sessionId, startedAt) {
    const [row] = await query<Record<string, unknown>>(ctx,
      `SELECT data, time_created FROM message WHERE session_id = '${sessionId}' `
      + `AND time_created >= ${Math.floor(startedAt)} AND json_extract(data, '$.role') = 'assistant' `
      + 'ORDER BY time_created DESC, id DESC LIMIT 1');
    if (!row || !Number.isFinite(Number(row.time_created)) || Number(row.time_created) < startedAt) return null;
    const message = parseJsonObject(row.data);
    const error = message && isRecord(message.error) ? message.error : null;
    if (!error || !isRecord(error.data)) return null;
    const data = error.data;
    // OpenCode's ACP error only says APIError; the provider's code/param live in
    // responseBody. Select those fields, never expose headers, URLs or raw JSON.
    const body = typeof data.responseBody === 'string' && data.responseBody.length <= 65_536
      ? parseJsonObject(data.responseBody) : null;
    const details = sessionFailureDetails({ ...data, ...(body && isRecord(body.error) ? { error: body.error } : {}) });
    const provider = typeof message?.providerID === 'string' ? message.providerID : '';
    const model = typeof message?.modelID === 'string' ? message.modelID : '';
    const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const [previous] = await query<Record<string, unknown>>(ctx,
      `SELECT data FROM message WHERE session_id = '${sessionId}' `
      + `AND time_created <= ${Math.floor(Number(row.time_created))} `
      + "AND json_extract(data, '$.role') = 'assistant' AND json_extract(data, '$.error') IS NULL "
      + "AND json_extract(data, '$.finish') IS NOT NULL "
      + `AND json_extract(data, '$.providerID') = ${sqlString(provider)} AND json_extract(data, '$.modelID') = ${sqlString(model)} `
      + 'ORDER BY time_created DESC, id DESC LIMIT 1');
    const previousMessage = parseJsonObject(previous?.data);
    const tokens = previousMessage && isRecord(previousMessage.tokens) ? previousMessage.tokens : {};
    const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    const cache = isRecord(tokens.cache) ? tokens.cache : {};
    const previousTokens = count(tokens.total) || count(tokens.input) + count(tokens.output) + count(cache.read) + count(cache.write);
    return { ...details, provider: provider.slice(0, 160), model: model.slice(0, 160), previousTokens, compactCommand: '/compact' };
  },

  /** 마지막 step-finish 하나만 질의한다(ACP 어댑터가 usage 를 안 줄 때의 메꿈). */
  async readLatestUsage(ctx, sessionId) {
    const rows = await query<Record<string, unknown>>(
      ctx,
      "SELECT data FROM part WHERE session_id = '" + sessionId + "' AND data LIKE '%step-finish%' "
      + 'ORDER BY time_created DESC, id DESC LIMIT 1',
    );
    for (const row of rows) {
      const usage = opencodeUsageFromPart(parseJsonObject(row?.data));
      if (usage) return usage;
    }
    return null;
  },

  /** `time_archived` 가 찍힌 세션은 opencode 에서 보관 처리된 것이므로 제외한다. */
  async listSessions(ctx) {
    const select = (columns: string) => `SELECT ${columns} FROM session `
      + 'WHERE time_archived IS NULL AND parent_id IS NULL '
      + `ORDER BY time_updated DESC LIMIT ${ctx.listLimit}`;
    const columns = 'id, directory, title, time_created, time_updated';
    // 컨텍스트 크기를 같은 질의에 싣는다 — 질의 하나가 opencode 프로세스 하나(약 1초)라 따로 물으면 목록이 그만큼
    // 늦어진다. 그 열 때문에 질의가 깨지면(message 모양이 다른 버전) 열 없이 다시 묻는다: 목록이 통째로 비면 안 된다.
    // opencode 가 없거나 멎은 경우는 다시 물어도 같으므로 빈 목록으로 답한다.
    let rows: Record<string, unknown>[];
    try {
      rows = await query<Record<string, unknown>>(ctx, select(`${columns}, (${lastCallSql('session.id')}) AS last_call`), { strict: true });
    } catch (err: any) {
      rows = err?.code === 'ENOENT' || err?.code === 'ETIMEDOUT' ? [] : await query<Record<string, unknown>>(ctx, select(columns));
    }
    const out: CliSessionSummary[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = typeof row.id === 'string' ? row.id : '';
      const cwd = typeof row.directory === 'string' ? row.directory : '';
      if (!id || !cwd) continue;
      // 시각은 epoch ms 정수다. 못 읽으면 그 세션만 버리지 말고 updated 를 created 로,
      // 둘 다 없으면 0 으로 접어 목록에는 남긴다(정렬 맨 뒤로 간다).
      const created = toEpochMs(row.time_created);
      const updated = toEpochMs(row.time_updated) ?? created ?? 0;
      const contextTokens = contextTokensOfLastCall(row.last_call);
      out.push({
        cli: 'opencode',
        session_id: id,
        cwd,
        title: (typeof row.title === 'string' && row.title.trim()) || '(제목 없음)',
        created_at: created === null ? null : new Date(created).toISOString(),
        updated_at: new Date(updated).toISOString(),
        source: 'cli',
        ...(contextTokens !== undefined ? { context_tokens: contextTokens } : {}),
      });
    }
    return out;
  },

  /** 세션 하나의 가장 최근 모델 호출만 질의한다 — 목록과 같은 부질의다. */
  async readContextTokens(ctx, sessionId) {
    const [row] = await query<Record<string, unknown>>(ctx, `SELECT (${lastCallSql(`'${sessionId}'`)}) AS last_call`);
    return contextTokensOfLastCall(row?.last_call) ?? null;
  },

  /**
   * 기록은 `message`(역할) + `part`(내용) 로 들어 있다. `part.data` 의 모양은
   * `run --format json` 의 `tool_use.part` 와 **같은 객체**다(cli-adapters/opencode.ts 의
   * parseProgressEvent 가 이미 그 모양을 파싱한다) — 그래서 tool 은 거기서 쓰는
   * `tool` / `callID` / `state{status,input,output}` 를 그대로 읽는다.
   */
  async readHistory(ctx, sessionId, indexEntry) {
    const [session] = await query<Record<string, unknown>>(
      ctx,
      `SELECT id, directory, title, time_created, time_updated FROM session WHERE id = '${sessionId}' LIMIT 1`,
      { history: true },
    );
    if (!session && !indexEntry) return null;

    // 끝에서부터 historyLimit 건만 읽되 seq 는 절대 위치를 유지한다 — 파일 파서와 같은 규약이라
    // 같은 세션을 다시 읽어도 앞부분이 변하지 않는 한 같은 이벤트가 같은 id 를 갖는다.
    const [countRow] = await query<Record<string, unknown>>(ctx, `SELECT count(*) AS n FROM part WHERE session_id = '${sessionId}'`, { history: true });
    const total = Number(countRow?.n ?? 0) || 0;
    const offset = Math.max(0, total - ctx.historyLimit);
    const rows = await query<Record<string, unknown>>(
      ctx,
      'SELECT p.id AS part_id, p.message_id AS message_id, p.time_created AS part_time, '
      + `${historyPartProjection()} AS part_data, json_object('role', json_extract(m.data, '$.role')) AS message_data `
      + 'FROM part p JOIN message m ON m.id = p.message_id '
      + `WHERE p.session_id = '${sessionId}' `
      // id 는 시간순으로 증가하는 ULID 계열이라 같은 ms 에 찍힌 part 의 순서까지 고정해 준다.
      + `ORDER BY p.time_created ASC, p.id ASC LIMIT ${ctx.historyLimit} OFFSET ${offset}`,
      { history: true },
    );

    const events: HistoryEvent[] = [];
    // `file` 파트의 상대 경로 기준 — `@` 로 참조한 프로젝트 파일용.
    const sessionDir = typeof session?.directory === 'string' ? session.directory : '';
    for (const row of rows) {
      const part = parseJsonObject(row.part_data);
      const message = parseJsonObject(row.message_data);
      if (!part) continue;
      const turnId = typeof row.message_id === 'string' ? row.message_id : '';
      const createdAt = new Date(toEpochMs(row.part_time) ?? Date.now()).toISOString();
      const push = (type: string, payload: Record<string, unknown>) => {
        events.push({ id: '', seq: 0, turn_id: turnId, type, payload: boundHistoryPayload(payload), created_at: createdAt });
      };
      const role = typeof message?.role === 'string' ? message.role : 'assistant';
      switch (part.type) {
        case 'text': {
          const rawText = typeof part.text === 'string' ? part.text : '';
          // 매니저가 턴 앞에 붙인 operator 지침 블록은 사용자 말이 아니다 — 떼어서 system 이벤트로 남긴다.
          const prefix = role === 'user' ? splitManagerPromptPrefix(rawText) : null;
          if (prefix?.operatorInstructions) push('system', operatorInstructionsEventPayload(prefix.operatorInstructions));
          const text = prefix ? prefix.text : rawText;
          if (!text.trim()) break;
          // 사용자 턴에 CLI 가 끼워 넣는 컨텍스트(지침·환경 블록)는 프롬프트가 아니다.
          if (role === 'user') {
            if (!isSyntheticPrompt(text)) push('user_prompt', { text });
          } else {
            push('text', { text });
          }
          break;
        }
        case 'reasoning': {
          const text = typeof part.text === 'string' ? part.text : '';
          // 빈 reasoning 은 실제로 흔하다(암호화된 추론만 있고 본문이 없는 경우).
          if (text.trim()) push('reasoning', { text });
          break;
        }
        case 'tool': {
          const state = isRecord(part.state) ? part.state : {};
          const toolName = typeof part.tool === 'string' ? part.tool : 'tool';
          const callId = typeof part.callID === 'string' ? part.callID : (typeof row.part_id === 'string' ? row.part_id : toolName);
          push('tool_call', { tool_call_id: callId, title: toolName, ...(state.input !== undefined ? { input: state.input } : {}) });
          if (state.status !== undefined || state.output !== undefined) {
            push('tool_update', {
              tool_call_id: callId,
              ...(typeof state.status === 'string' ? { status: state.status } : {}),
              ...(state.output !== undefined ? { output: state.output } : {}),
            });
          }
          break;
        }
        case 'step-finish': {
          // 여기에만 토큰/비용이 있다. 예전엔 이 갈래를 "보일 것이 없다"로 버려서
          // opencode 세션 전사에 사용량이 한 번도 나오지 않았다.
          const usage = opencodeUsageFromPart(part);
          if (usage) push('usage', usageEventPayload(usage));
          break;
        }
        case 'file': {
          // 붙여넣은 그림(data URL)이나 `@` 로 참조한 이미지 파일. 이미지 블록 → 보관 후
          // 참조만 이벤트로 싣는다(claude 스캐너의 pushImage 와 같은 통로). 바이트를 payload 에
          // 실으면 상한에 걸려 잘리고, 보관 통로가 없으면(테스트·구버전 호출자) 건너뛴다.
          if (!ctx.storeImage) break;
          const mime = previewImageMime(part.mime);
          const url = typeof part.url === 'string' ? part.url : '';
          if (!mime || !url) break;
          const base64 = await readFilePartImage(url, mime, sessionDir).catch(() => null);
          if (!base64) break;
          const stored = await ctx.storeImage(sessionId, base64, role === 'user' ? 'user' : 'agent').catch(() => null);
          if (!stored) break;
          push('image', {
            image_ref: stored.ref,
            mime_type: mime,
            size: stored.size,
          });
          break;
        }
        default:
          // step-start / snapshot … — 트랜스크립트에 보일 것이 없다.
          break;
      }
    }

    const created = toEpochMs(session?.time_created);
    const updated = toEpochMs(session?.time_updated) ?? created;
    return {
      events,
      // seq 는 **부분(part) 위치** 기준의 절대값이다 — 화면에 안 그리는 part(step-start 등)를
      // 건너뛰어 생기는 구멍은 신경 쓰지 않는다. 재조회 때 같은 이벤트가 같은 id 를 갖는 것이 목적.
      total,
      offset,
      title: (typeof session?.title === 'string' ? session.title : '') || '(제목 없음)',
      cwd: (typeof session?.directory === 'string' && session.directory) || '',
      createdAt: created === null || created === undefined ? null : new Date(created).toISOString(),
      updatedAt: updated === null || updated === undefined ? null : new Date(updated).toISOString(),
    };
  },
};
