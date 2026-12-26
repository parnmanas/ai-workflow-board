// Claude Code 세션 기록 스캐너 — `$CLAUDE_CONFIG_DIR/projects/<cwd>/<id>.jsonl`.
// 기록을 전사 이벤트로 푸는 규칙은 `transcript.ts` 에 있다.

import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  cleanTitle,
  CONTEXT_SCAN_INFO_BYTES,
  CONTEXT_SCAN_LIST_BYTES,
  HEAD_BYTES,
  isRecord,
  isSyntheticPrompt,
  splitManagerPromptPrefix,
  latestContextTokens,
  latestRecordFields,
  parseLines,
  readChunk,
  recordString,
  SESSION_ID_RE,
  statJsonlFiles,
  TAIL_BYTES,
  textOfBlocks,
} from '../../agent-session-history.js';
import { sumTokens } from '../../session-usage.js';
import type { CliSessionRecordSettings, CliSessionStoreContext, CliSessionStoreDriver, CliSessionSummary } from '../cli-module.js';
import { claudeTranscript, claudeUsageFromMessage } from './transcript.js';

export { claudeToolKind, claudeUsageFromMessage } from './transcript.js';

/**
 * `message.usage` → 그 API 호출이 **본** 컨텍스트 크기: input + cache_read + cache_creation(입력 쪽 전부).
 * `input_tokens` 하나만 보면 캐시를 뺀 2 같은 수가 나온다. 출력은 넣지 않는다 — 세션의 "지금 컨텍스트"는
 * 가장 최근 호출의 입력이다.
 */
export function claudeContextTokens(message: Record<string, any> | null): number | undefined {
  const usage = message && isRecord(message.usage) ? message.usage : null;
  return usage ? sumTokens(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens) : undefined;
}

/**
 * 기록의 줄 하나가 말해 주는 "지금 컨텍스트 크기" — 파일 끝에서부터 거꾸로 물어 처음 답하는 줄이 세션의 값이다
 * (`latestContextTokens`). `undefined` = 이 줄은 아니다, `null` = 여기서 멈추되 크기는 모른다.
 *
 *  - main chain 의 assistant 레코드 **하나**(= API 호출 하나)의 입력 쪽. 턴의 호출들을 더하지 않는다 — tool 왕복
 *    다섯 번을 더하면 같은 컨텍스트를 다섯 번 센다. usage 가 0 인 합성 답(`<synthetic>` — API 오류)은 건너뛴다.
 *  - 서브에이전트(sidechain) 호출은 자기 컨텍스트라 세지 않는다.
 *  - 압축 경계(`compact_boundary`) 뒤에 아직 답이 없으면 그 앞의 usage 는 압축 **전** 크기다. Claude Code 가 경계에
 *    남긴 압축 뒤 추정치(`compactMetadata.postTokens`)를 쓰고, 그것도 없으면 모른다고 답한다.
 */
export function claudeContextTokensOfLine(line: string): number | null | undefined {
  // 대부분의 줄(tool 결과·첨부 등)은 풀지 않고 넘긴다 — JSON 문자열 안의 따옴표는 `\"` 라 본문에는 걸리지 않는다.
  if (!line.includes('"usage"') && !line.includes('"compact_boundary"')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined; // 쓰는 중인 마지막 줄
  }
  if (!isRecord(rec) || rec.isSidechain) return undefined;
  if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
    return sumTokens(isRecord(rec.compactMetadata) ? rec.compactMetadata.postTokens : undefined) ?? null;
  }
  if (rec.type !== 'assistant') return undefined;
  return claudeContextTokens(isRecord(rec.message) ? rec.message : null);
}

export async function claudeMeta(path: string, size: number): Promise<{ sessionId: string; cwd: string; title: string; createdAt: string | null } | null> {
  const headLen = Math.min(size, HEAD_BYTES);
  const head = parseLines(await readChunk(path, 0, headLen), false, size > headLen);
  // Claude resumes <id>.jsonl. Forks can begin with records copied from a parent session.
  const sessionId = basename(path, '.jsonl');
  if (!SESSION_ID_RE.test(sessionId)) return null;
  let cwd = '';
  let createdAt: string | null = null;
  let firstPrompt = '';
  let customTitle = '';
  const absorb = (rec: Record<string, any>) => {
    if (!cwd && typeof rec.cwd === 'string') cwd = rec.cwd;
    if (!createdAt && typeof rec.timestamp === 'string') createdAt = rec.timestamp;
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') customTitle = rec.customTitle;
    if (rec.type === 'summary' && typeof rec.summary === 'string' && !customTitle) customTitle = rec.summary;
    if (!firstPrompt && rec.type === 'user' && !rec.isSidechain && !rec.isMeta && !rec.isCompactSummary && isRecord(rec.message)) {
      const text = splitManagerPromptPrefix(textOfBlocks(rec.message.content)).text;
      if (text && !isSyntheticPrompt(text)) firstPrompt = text;
    }
  };
  for (const rec of head) absorb(rec);
  if (size > headLen) {
    const tailLen = Math.min(size - headLen, TAIL_BYTES);
    const tail = parseLines(await readChunk(path, size - tailLen, tailLen), true, false);
    for (const rec of tail) absorb(rec);
  }
  if (!firstPrompt && !customTitle) return null; // 빈 세션(프롬프트 없음)
  return { sessionId, cwd, title: cleanTitle(customTitle || firstPrompt), createdAt };
}

/**
 * 레코드 하나에 실린 실행 설정. 모델은 API 가 답한 `message.model` 이 먼저다(backend profile 이면
 * 고른 이름과 다르다) — 오류 같은 합성 답은 `<synthetic>` 이라 고른 `requestedModel` 로 떨어진다.
 * 권한 모드는 사용자 레코드에, effort 는 assistant 레코드에 실린다.
 */
function claudeSettingsOf(rec: Record<string, any>): Partial<CliSessionRecordSettings> | null {
  if (rec.isSidechain) return null;
  const out: Partial<CliSessionRecordSettings> = {
    mode: recordString(rec.permissionMode),
    cli_version: recordString(rec.version),
    git_branch: recordString(rec.gitBranch),
    client: recordString(rec.entrypoint),
    last_record_at: recordString(rec.timestamp),
  };
  if (rec.type === 'assistant') {
    const answered = isRecord(rec.message) ? recordString(rec.message.model) : undefined;
    out.model = answered && answered !== '<synthetic>' ? answered : recordString(rec.requestedModel);
    out.effort = recordString(rec.effort) ?? recordString(rec.perTurnEffort);
  }
  return out;
}

async function findSessionFile(ctx: CliSessionStoreContext, sessionId: string): Promise<string | null> {
  const projectsDir = join(ctx.home, 'projects');
  let dirs: string[];
  try {
    dirs = await readdir(projectsDir);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const candidate = join(projectsDir, dir, `${sessionId}.jsonl`);
    try {
      await stat(candidate);
      return candidate;
    } catch {
      /* next */
    }
  }
  return null;
}

export const claudeSessionStore: CliSessionStoreDriver = {
  findSessionFile,

  /**
   * 파일 **꼬리만** 읽어 마지막 assistant 레코드의 usage 를 돌려준다. 라이브 턴이
   * 끝났는데 ACP 어댑터(`claude-agent-acp`)가 usage 를 보고하지 않았을 때 쓰는
   * 메꿈용이다 — 어댑터가 무엇을 주든 claude 자신의 기록은 항상 usage 를 남긴다.
   */
  async readLatestUsage(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    try {
      const st = await stat(path);
      const len = Math.min(st.size, TAIL_BYTES);
      const records = parseLines(await readChunk(path, st.size - len, len), st.size > len, false);
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const rec = records[i];
        if (rec?.type !== 'assistant' || rec.isSidechain) continue;
        const usage = claudeUsageFromMessage(isRecord(rec.message) ? rec.message : null);
        if (usage) return usage;
      }
      return null;
    } catch {
      return null;
    }
  },

  async listSessions(ctx) {
    const projectsDir = join(ctx.home, 'projects');
    let dirs: string[];
    try {
      dirs = await readdir(projectsDir);
    } catch {
      return [];
    }
    const paths: string[] = [];
    for (const dir of dirs) {
      const full = join(projectsDir, dir);
      let entries;
      try {
        entries = await readdir(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        // agent-*.jsonl 은 서브에이전트(sidechain) 전용 파일이라 세션이 아니다.
        if (!entry.isFile() || !entry.name.endsWith('.jsonl') || entry.name.startsWith('agent-')) continue;
        paths.push(join(full, entry.name));
      }
    }
    const files = await statJsonlFiles(paths, stat);
    const out: CliSessionSummary[] = [];
    for (const file of files) {
      if (out.length >= ctx.listLimit) break;
      const meta = await claudeMeta(file.path, file.size);
      if (!meta) continue;
      const contextTokens = await latestContextTokens(file, CONTEXT_SCAN_LIST_BYTES, claudeContextTokensOfLine);
      out.push({
        cli: 'claude',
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

  /** 기록 꼬리에서 가장 최근 API 호출의 입력 크기를 읽는다 — 목록보다 멀리(32MiB) 거슬러 간다. */
  async readContextTokens(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    try {
      const st = await stat(path);
      return await latestContextTokens({ path, size: st.size, mtimeMs: st.mtimeMs }, CONTEXT_SCAN_INFO_BYTES, claudeContextTokensOfLine) ?? null;
    } catch {
      return null;
    }
  },

  async readSessionInfo(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    const st = await stat(path);
    const meta = await claudeMeta(path, st.size);
    if (!meta) return null;
    return {
      summary: {
        cli: 'claude',
        session_id: meta.sessionId,
        cwd: meta.cwd,
        title: meta.title,
        created_at: meta.createdAt,
        updated_at: new Date(st.mtimeMs).toISOString(),
        source: 'cli',
        size_bytes: st.size,
      },
      settings: await latestRecordFields<CliSessionRecordSettings>(path, st.size, ['model', 'mode'], claudeSettingsOf),
    };
  },

  transcript: claudeTranscript,
};
