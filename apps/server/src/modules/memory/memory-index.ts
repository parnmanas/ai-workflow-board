import { DataSource } from 'typeorm';
import { MemoryEntry } from '../../entities/MemoryEntry';
import type { KnowledgeMemoryLine } from '../../common/ticket-work-order';
import { applicableEntries } from './memory-format';

/** 지시문 · get_knowledge 에 싣는 목차 줄 수. 넘는 것은 개수만 알리고 list_memory 로 읽게 한다. */
export const MEMORY_INDEX_PROMPT_MAX = 120;

export interface MemoryIndexContext {
  accountId: string;
  projectId?: string | null;
  /** 실행하는 호스트(RuntimeHost.id). 있으면 그 호스트 범위와 그 호스트의 폴더 범위가 더해진다. */
  hostId?: string | null;
  /** 프로젝트가 아닌 작업 폴더에서 도는 실행이면 그 폴더. */
  folder?: string | null;
}

/** 그 실행에 해당하는 항목 — 이름이 같으면 좁은 범위가 이긴다(호스트의 파일로 복사되는 것과 같은 규칙). */
export async function applicableMemory(dataSource: DataSource, ctx: MemoryIndexContext): Promise<MemoryEntry[]> {
  const entries = await dataSource.getRepository(MemoryEntry).find({ where: { account_id: ctx.accountId } });
  return applicableEntries(entries, { host_id: ctx.hostId || '', folder: ctx.folder || '', project_id: ctx.projectId || null, label: '' });
}

/**
 * AWB 메모리의 목차(docs/memory.md "프롬프트") — 이름 · 한 줄 설명 · 범위. 본문은 `get_memory` 로 읽는다.
 * Claude 는 프로젝트 폴더에서 같은 내용을 auto memory 로도 받지만, 티켓 worktree 처럼 폴더가 다른 실행과
 * auto memory 가 없는 CLI 는 이 목차가 유일한 길이다.
 */
export async function memoryIndexFor(dataSource: DataSource, ctx: MemoryIndexContext): Promise<{ lines: KnowledgeMemoryLine[]; total: number }> {
  const entries = await applicableMemory(dataSource, ctx);
  const rank: Record<string, number> = { local: 0, host: 1, project: 2, shared: 3 };
  const ordered = entries.slice().sort((a, b) => (rank[a.scope] ?? 9) - (rank[b.scope] ?? 9) || a.name.localeCompare(b.name));
  return {
    lines: ordered.slice(0, MEMORY_INDEX_PROMPT_MAX).map((e) => ({ name: e.name, description: e.hook || e.description, scope: e.scope })),
    total: ordered.length,
  };
}
