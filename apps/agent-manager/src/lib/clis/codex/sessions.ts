// Codex 세션 기록 스캐너 — `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`.
// 기록을 전사 이벤트로 푸는 규칙은 `transcript.ts` 에 있다.

import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  cleanTitle,
  CONTEXT_SCAN_INFO_BYTES,
  CONTEXT_SCAN_LIST_BYTES,
  HEAD_BYTES,
  isRecord,
  latestContextTokens,
  latestRecordFields,
  parseLines,
  readChunk,
  recordString,
  SESSION_ID_RE,
  statJsonlFiles,
  TAIL_BYTES,
  walkJsonl,
} from '../../agent-session-history.js';
import type { SessionUsageLimits } from '../../session-usage-limits.js';
import type { CliSessionRecordSettings, CliSessionStoreContext, CliSessionStoreDriver, CliSessionSummary } from '../cli-module.js';
import { watchCodexRollout } from './rollout-watcher.js';
import { codexTranscript, codexUsageFromRecord, codexUserPrompt } from './transcript.js';
import { codexUsageLimits } from './usage-limits.js';

export { codexToolKind, codexUsageFromInfo } from './transcript.js';

/**
 * rollout 의 줄 하나가 말해 주는 "지금 컨텍스트 크기" — 파일 끝에서부터 거꾸로 물어 처음 답하는 줄이 세션의 값이다
 * (`latestContextTokens`). `undefined` = 이 줄은 아니다, `null` = 여기서 멈추되 크기는 모른다.
 *
 * 압축 레코드(`compacted`)를 token_count 보다 먼저 만나면 그 앞의 값은 압축 **전** 크기라 모른다고 답한다. 이 레코드는
 * 교체된 기록 전체를 담아 수 MB 라서 JSON 으로 풀지 않고 머리만 본다.
 */
export function codexContextTokensOfLine(line: string): number | null | undefined {
  if (/"type"\s*:\s*"compacted"/.test(line.slice(0, 256))) return null;
  if (!line.includes('token_count') && !line.includes('token_usage_record')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined; // 쓰는 중인 마지막 줄
  }
  return isRecord(rec) ? codexUsageFromRecord(rec)?.context_tokens : undefined;
}

interface CodexMeta {
  sessionId: string;
  cwd: string;
  title: string;
  createdAt: string | null;
  /** 머리의 `session_meta` 에만 있는 실행 정보 — 꼬리를 읽는 설정 조회가 보탠다. */
  settings: Pick<CliSessionRecordSettings, 'cli_version' | 'git_branch' | 'client'>;
}

export async function codexMeta(path: string, size: number): Promise<CodexMeta | null> {
  const headLen = Math.min(size, HEAD_BYTES);
  const head = parseLines(await readChunk(path, 0, headLen), false, size > headLen);
  let sessionId = '';
  let cwd = '';
  let createdAt: string | null = null;
  let firstPrompt = '';
  let settings: CodexMeta['settings'] = {};
  for (const rec of head) {
    const payload = isRecord(rec.payload) ? rec.payload : {};
    if (rec.type === 'session_meta') {
      // Child rollouts share the sessions directory but are controlled by their
      // parent. Codex v2 refuses to resume them as standalone ACP sessions.
      if (payload.source === 'subagent' || (isRecord(payload.source) && 'subagent' in payload.source)) return null;
      sessionId = typeof payload.id === 'string' ? payload.id : sessionId;
      cwd = typeof payload.cwd === 'string' ? payload.cwd : cwd;
      createdAt = typeof payload.timestamp === 'string' ? payload.timestamp : createdAt;
      settings = {
        cli_version: recordString(payload.cli_version),
        git_branch: isRecord(payload.git) ? recordString(payload.git.branch) : undefined,
        client: recordString(payload.originator),
      };
    } else if (!firstPrompt) {
      firstPrompt = codexUserPrompt(rec.type, payload)?.title ?? '';
    }
  }
  if (!sessionId) {
    const match = basename(path, '.jsonl').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (match) sessionId = match[1];
  }
  if (!SESSION_ID_RE.test(sessionId) || !cwd) return null;
  if (!firstPrompt) return null;
  return { sessionId, cwd, title: cleanTitle(firstPrompt), createdAt, settings };
}

/** `turn_context` 는 턴마다 그 턴의 모델·effort·승인 정책을 남긴다 — 마지막 것이 세션이 마지막으로 돈 설정이다. */
function codexSettingsOf(rec: Record<string, any>): Partial<CliSessionRecordSettings> | null {
  const at = recordString(rec.timestamp);
  const payload = isRecord(rec.payload) ? rec.payload : null;
  if (rec.type !== 'turn_context' || !payload) return at ? { last_record_at: at } : null;
  const collaboration = isRecord(payload.collaboration_mode) ? payload.collaboration_mode : {};
  const collaborationSettings = isRecord(collaboration.settings) ? collaboration.settings : {};
  const sandbox = isRecord(payload.sandbox_policy) ? payload.sandbox_policy.type : payload.sandbox_policy;
  return {
    model: recordString(payload.model) ?? recordString(collaborationSettings.model),
    effort: recordString(payload.effort) ?? recordString(collaborationSettings.reasoning_effort),
    mode: recordString(payload.approval_policy),
    sandbox: recordString(sandbox),
    collaboration_mode: recordString(collaboration.mode),
    last_record_at: at,
  };
}

async function findSessionFile(ctx: CliSessionStoreContext, sessionId: string): Promise<string | null> {
  const paths: string[] = [];
  await walkJsonl(join(ctx.home, 'sessions'), 4, paths);
  return paths.find((p) => basename(p, '.jsonl').endsWith(`-${sessionId}`)) ?? null;
}

export const codexSessionStore: CliSessionStoreDriver = {
  findSessionFile,
  watchNativeEvents: (ctx, sessionId, receive, tool) => watchCodexRollout(() => findSessionFile(ctx, sessionId), receive, tool),

  async readLatestUsageLimits(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return [];
    const st = await stat(path);
    const len = Math.min(st.size, 1024 * 1024);
    const records = parseLines(await readChunk(path, st.size - len, len), st.size > len, true);
    const latest = new Map<string, SessionUsageLimits>();
    for (const record of records) {
      const limits = codexUsageLimits(record);
      if (limits) latest.set(limits.limit_id, limits);
    }
    return [...latest.values()].slice(-8);
  },

  /** 파일 꼬리에서 마지막 token_count 를 읽는다(ACP 어댑터가 usage 를 안 줄 때의 메꿈). */
  async readLatestUsage(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    try {
      const st = await stat(path);
      const len = Math.min(st.size, TAIL_BYTES);
      const records = parseLines(await readChunk(path, st.size - len, len), st.size > len, false);
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const usage = codexUsageFromRecord(records[i] ?? {});
        if (usage) return usage;
      }
      return null;
    } catch {
      return null;
    }
  },

  async listSessions(ctx) {
    const paths: string[] = [];
    await walkJsonl(join(ctx.home, 'sessions'), 4, paths);
    const files = await statJsonlFiles(paths.filter((p) => basename(p).startsWith('rollout-')), stat);
    const out: CliSessionSummary[] = [];
    for (const file of files) {
      if (out.length >= ctx.listLimit) break;
      const meta = await codexMeta(file.path, file.size);
      if (!meta) continue;
      const contextTokens = await latestContextTokens(file, CONTEXT_SCAN_LIST_BYTES, codexContextTokensOfLine);
      out.push({
        cli: 'codex',
        session_id: meta.sessionId,
        cwd: meta.cwd,
        title: meta.title,
        created_at: meta.createdAt,
        updated_at: new Date(file.mtimeMs).toISOString(),
        source: 'cli',
        size_bytes: file.size,
        ...(contextTokens !== undefined ? { context_tokens: contextTokens } : {}),
      });
    }
    return out;
  },

  /** rollout 꼬리에서 가장 최근 API 호출의 입력 크기를 읽는다 — 목록보다 멀리(32MiB) 거슬러 간다. */
  async readContextTokens(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    try {
      const st = await stat(path);
      return await latestContextTokens({ path, size: st.size, mtimeMs: st.mtimeMs }, CONTEXT_SCAN_INFO_BYTES, codexContextTokensOfLine) ?? null;
    } catch {
      return null;
    }
  },

  async readSessionInfo(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    const st = await stat(path);
    const meta = await codexMeta(path, st.size);
    if (!meta) return null;
    const recorded = await latestRecordFields<CliSessionRecordSettings>(path, st.size, ['model'], codexSettingsOf);
    const settings: CliSessionRecordSettings = { ...recorded };
    for (const [key, value] of Object.entries(meta.settings) as Array<[keyof CodexMeta['settings'], string | undefined]>) {
      if (value !== undefined) settings[key] = value;
    }
    return {
      summary: {
        cli: 'codex',
        session_id: meta.sessionId,
        cwd: meta.cwd,
        title: meta.title,
        created_at: meta.createdAt,
        updated_at: new Date(st.mtimeMs).toISOString(),
        source: 'cli',
        size_bytes: st.size,
      },
      settings,
    };
  },

  transcript: codexTranscript,
};
