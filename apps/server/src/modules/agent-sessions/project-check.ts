import { inFolder } from './folder-path';

/**
 * Project check — 서버가 보는 결과와 그 순수 규칙(docs/project-check.md). 검사는 각 Runtime Host 의 Agent Manager
 * 가 한다(`apps/agent-manager/src/lib/project-check.ts`, 읽기 전용). 서버는 매니저의 답을 그대로 믿지 않고 모양과
 * 길이를 다시 맞춘 뒤, 지금 턴 중인 세션이 쓰는 저장소에 `in_use` 를 붙인다.
 */

export const PROJECT_LEFTOVERS = [
  'uncommitted', 'untracked', 'unpushed', 'behind', 'stash', 'worktree', 'detached', 'operation', 'branch', 'unreadable',
] as const;
export type ProjectLeftover = (typeof PROJECT_LEFTOVERS)[number];

export interface CheckedWorktree {
  path: string;
  /** detached HEAD 면 null. */
  branch: string | null;
  detached: boolean;
  head: string;
  /** 체크아웃된 커밋을 만든 때. 알려 주지 않는 매니저면 null. */
  last_commit_at: string | null;
  upstream: string | null;
  upstream_gone: boolean;
  ahead: number | null;
  /** `remote_unfetched` 와 함께 null — 원격이 앞서 있지만 몇 커밋인지 모른다(아직 fetch 하지 않은 커밋). */
  behind: number | null;
  /** ahead/behind 를 마지막 fetch 가 아니라 방금 원격의 브랜치 끝과 견줬다. */
  remote_checked: boolean;
  remote_unfetched: boolean;
  /** 어느 원격에도 없는 커밋 수(upstream 없는 브랜치 · detached HEAD). 모르면 null. */
  unpushed_commits: number | null;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  staged_files: string[];
  unstaged_files: string[];
  untracked_files: string[];
  operation: string | null;
  locked: boolean;
  /** 폴더는 없고 기록만 남은 worktree. */
  prunable: boolean;
  /** AWB 가 티켓용으로 만든 worktree(`.awb/wt/<ticket>`). */
  managed: boolean;
  error: string | null;
}

export interface CheckedBranch {
  name: string;
  upstream: string | null;
  upstream_gone: boolean;
  unpushed_commits: number;
  last_commit_at: string | null;
}

export interface CheckedSessionRef {
  cli: string;
  session_id: string;
  title: string;
  cwd: string;
  last_used_at: string | null;
}

export interface CheckedRepository {
  /** 저장소의 주 worktree. */
  path: string;
  sources: Array<'project' | 'session'>;
  project_id: string | null;
  project: string | null;
  /** 자격 증명을 가린 원격 주소. */
  remote: { name: string; url: string } | null;
  remote_count: number;
  remote_check: { attempted: boolean; ok: boolean; reason: string | null; last_fetch_at: string | null };
  main: CheckedWorktree;
  worktrees: CheckedWorktree[];
  worktrees_omitted: number;
  stash_count: number;
  stashes: string[];
  /** 어디에도 체크아웃되지 않았는데 푸시 안 된 커밋이 있는 로컬 브랜치. */
  branches: CheckedBranch[];
  branches_omitted: number;
  lfs: { tracked: boolean; unpushed_files: number | null; examples: string[] };
  /** 이 저장소(또는 그 worktree)에서 지금 턴 중인 세션. */
  busy_sessions: CheckedSessionRef[];
  /** 이 저장소를 마지막으로 쓴 세션. */
  last_session: CheckedSessionRef | null;
  leftovers: ProjectLeftover[];
  errors: string[];
  /** 지금 작업 중인 세션이 있다 — 상태가 아직 움직이는 중이라 보고에서 뺀다. */
  in_use: boolean;
  /** `behind`(pull 만 하면 되는 것) 말고 남은 것이 있다. */
  unfinished: boolean;
}

export interface SkippedFolder {
  path: string;
  project: string | null;
  reason: string;
}

/** 프로젝트 폴더나 홈 폴더가 있는 디스크 하나. */
export interface CheckedDisk {
  path: string;
  /** 홈 폴더가 여기 있다 — 세션의 캐시와 작업 사본이 쌓이는 곳. */
  home: boolean;
  /** 여기에 있는, 등록된 프로젝트 폴더. */
  folders: string[];
  free_bytes: number;
  total_bytes: number;
}

/** `checked` 가 아니면 그 Host 는 "확인 못 함" 이다. */
export type HostCheckStatus = 'checked' | 'offline' | 'unsupported' | 'timeout' | 'failed';

export interface HostProjectCheck {
  manager_id: string;
  host: string;
  status: HostCheckStatus;
  /** 확인하지 못한 까닭. */
  error: string | null;
  agent_manager_version: string | null;
  last_seen_at: string | null;
  checked_at: string | null;
  duration_ms: number | null;
  git_version: string | null;
  /** 원격에 브랜치 끝을 물었나(`git ls-remote` — fetch 는 하지 않는다). */
  remote_requested: boolean;
  /** 시간·개수 한도로 일부 저장소를 검사하지 못했다. */
  truncated: boolean;
  scope: { project_folders: number; session_folders: number; session_days: number } | null;
  /** 비어 있으면 모른다(디스크를 알려 주지 않는 매니저). */
  disks: CheckedDisk[];
  repositories: CheckedRepository[];
  skipped: SkippedFolder[];
}

export interface AccountProjectCheck {
  checked_at: string;
  hosts: HostProjectCheck[];
}

/** 서버가 아는, 지금 턴 중인 세션. */
export interface WorkingSession {
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
}

const MAX_REPOSITORIES = 80;
const MAX_WORKTREES = 16;
const MAX_BRANCHES = 12;
const MAX_FILES = 6;
const MAX_SESSIONS = 8;
const MAX_SKIPPED = 60;
const MAX_DISKS = 8;

function text(value: unknown, max = 300): string {
  if (typeof value !== 'string') return '';
  // 파일·브랜치 이름에는 무엇이든 올 수 있다 — 제어 문자를 없애 한 줄로 만든다.
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function textOrNull(value: unknown, max = 300): string | null {
  return text(value, max) || null;
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 10_000_000) : 0;
}

function countOrNull(value: unknown): number | null {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? null : count(value);
}

function list<T>(value: unknown, max: number, map: (item: any) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    const mapped = map(item);
    if (mapped !== null) out.push(mapped);
    if (out.length >= max) break;
  }
  return out;
}

const files = (value: unknown) => list(value, MAX_FILES, (item) => textOrNull(item, 200));

function worktree(raw: any): CheckedWorktree | null {
  const path = text(raw?.path, 1024);
  if (!path) return null;
  return {
    path,
    branch: textOrNull(raw.branch, 200),
    detached: raw.detached === true,
    head: text(raw.head, 64),
    last_commit_at: textOrNull(raw.last_commit_at, 64),
    upstream: textOrNull(raw.upstream, 200),
    upstream_gone: raw.upstream_gone === true,
    ahead: countOrNull(raw.ahead),
    behind: countOrNull(raw.behind),
    remote_checked: raw.remote_checked === true,
    remote_unfetched: raw.remote_unfetched === true,
    unpushed_commits: countOrNull(raw.unpushed_commits),
    staged: count(raw.staged),
    unstaged: count(raw.unstaged),
    untracked: count(raw.untracked),
    conflicted: count(raw.conflicted),
    staged_files: files(raw.staged_files),
    unstaged_files: files(raw.unstaged_files),
    untracked_files: files(raw.untracked_files),
    operation: textOrNull(raw.operation, 32),
    locked: raw.locked === true,
    prunable: raw.prunable === true,
    managed: raw.managed === true,
    error: textOrNull(raw.error, 300),
  };
}

function sessionRef(raw: any): CheckedSessionRef | null {
  const cli = text(raw?.cli, 64);
  const sessionId = text(raw?.session_id, 256);
  if (!cli || !sessionId) return null;
  return { cli, session_id: sessionId, title: text(raw.title, 200), cwd: text(raw.cwd, 1024), last_used_at: textOrNull(raw.last_used_at, 64) };
}

/** 아는 코드만, 정해진 순서로. */
function leftovers(value: unknown): ProjectLeftover[] {
  return Array.isArray(value) ? PROJECT_LEFTOVERS.filter((code) => value.includes(code)) : [];
}

/** `behind` 는 pull 만 하면 되는 상태라 끝나지 않은 작업으로 세지 않는다. */
export function hasUnfinishedWork(codes: readonly ProjectLeftover[]): boolean {
  return codes.some((code) => code !== 'behind');
}

/** 이 세션의 작업 폴더가 저장소(주 worktree 나 그 하위 폴더, 또는 다른 worktree) 안인가. */
export function sessionInRepository(cwd: string, repo: Pick<CheckedRepository, 'path' | 'worktrees'>): boolean {
  if (!cwd) return false;
  return inFolder(cwd, repo.path) || repo.worktrees.some((tree) => inFolder(cwd, tree.path));
}

function repository(raw: any, working: readonly WorkingSession[]): CheckedRepository | null {
  const main = worktree(raw?.main);
  const path = text(raw?.path, 1024);
  if (!main || !path) return null;
  const worktrees = list(raw.worktrees, MAX_WORKTREES, worktree);
  const codes = leftovers(raw.leftovers);
  const busy = list(raw.busy_sessions, MAX_SESSIONS, sessionRef);
  const shape = { path, worktrees };
  // 매니저가 본 것(프로세스 안의 턴)에 서버가 아는 라이브 상태를 더한다 — 어느 한쪽만 알아도 작업 중이다.
  for (const session of working) {
    if (busy.length >= MAX_SESSIONS) break;
    if (!sessionInRepository(session.cwd, shape)) continue;
    if (busy.some((ref) => ref.cli === session.cli && ref.session_id === session.session_id)) continue;
    busy.push({ cli: text(session.cli, 64), session_id: text(session.session_id, 256), title: text(session.title, 200), cwd: text(session.cwd, 1024), last_used_at: null });
  }
  const url = text(raw.remote?.url, 400);
  return {
    path,
    sources: (['project', 'session'] as const).filter((source) => Array.isArray(raw.sources) && raw.sources.includes(source)),
    project_id: textOrNull(raw.project_id, 64),
    project: textOrNull(raw.project, 200),
    remote: url ? { name: text(raw.remote?.name, 100) || 'origin', url } : null,
    remote_count: count(raw.remote_count),
    remote_check: {
      attempted: raw.remote_check?.attempted === true,
      ok: raw.remote_check?.ok === true,
      reason: textOrNull(raw.remote_check?.reason, 64),
      last_fetch_at: textOrNull(raw.remote_check?.last_fetch_at, 64),
    },
    main,
    worktrees,
    worktrees_omitted: count(raw.worktrees_omitted),
    stash_count: count(raw.stash_count),
    stashes: list(raw.stashes, 5, (item) => textOrNull(item, 200)),
    branches: list(raw.branches, MAX_BRANCHES, (item) => {
      const name = text(item?.name, 200);
      return name ? {
        name,
        upstream: textOrNull(item.upstream, 200),
        upstream_gone: item.upstream_gone === true,
        unpushed_commits: count(item.unpushed_commits),
        last_commit_at: textOrNull(item.last_commit_at, 64),
      } : null;
    }),
    branches_omitted: count(raw.branches_omitted),
    lfs: {
      tracked: raw.lfs?.tracked === true,
      unpushed_files: countOrNull(raw.lfs?.unpushed_files),
      examples: files(raw.lfs?.examples),
    },
    busy_sessions: busy,
    last_session: sessionRef(raw.last_session),
    leftovers: codes,
    errors: list(raw.errors, 4, (item) => textOrNull(item, 300)),
    in_use: busy.length > 0,
    unfinished: hasUnfinishedWork(codes),
  };
}

type HostResult = Pick<HostProjectCheck, 'checked_at' | 'duration_ms' | 'git_version' | 'remote_requested' | 'truncated' | 'scope' | 'disks' | 'repositories' | 'skipped'>;

/** 디스크 크기는 `count` 의 상한보다 크다. */
function bytes(value: unknown): number | null {
  const n = Number(value);
  return value !== null && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** 매니저의 답 → 서버가 내보내는 모양. `working` 은 그 Host 에서 서버가 아는, 지금 턴 중인 세션이다. */
export function normalizeHostResult(raw: any, working: readonly WorkingSession[] = []): HostResult {
  const scope = raw?.scope && typeof raw.scope === 'object' ? {
    project_folders: count(raw.scope.project_folders),
    session_folders: count(raw.scope.session_folders),
    session_days: count(raw.scope.session_days),
  } : null;
  return {
    checked_at: textOrNull(raw?.checked_at, 64),
    duration_ms: countOrNull(raw?.duration_ms),
    git_version: textOrNull(raw?.git_version, 64),
    remote_requested: raw?.remote_requested === true,
    truncated: raw?.truncated === true,
    scope,
    disks: list(raw?.disks, MAX_DISKS, (item) => {
      const path = text(item?.path, 1024);
      const free = bytes(item?.free_bytes);
      const total = bytes(item?.total_bytes);
      if (!path || free === null || !total) return null;
      return {
        path, home: item.home === true, folders: list(item.folders, MAX_REPOSITORIES, (folder) => textOrNull(folder, 1024)),
        free_bytes: free, total_bytes: total,
      };
    }),
    repositories: list(raw?.repositories, MAX_REPOSITORIES, (item) => repository(item, working)),
    skipped: list(raw?.skipped, MAX_SKIPPED, (item) => {
      const path = text(item?.path, 1024);
      return path ? { path, project: textOrNull(item.project, 200), reason: text(item.reason, 32) || 'unknown' } : null;
    }),
  };
}

// ─── 줄여서 보여 주기 ─────────────────────────────────────────────────────

/** 비어 있는 칸(0 · false · null · 빈 목록)을 뺀 사본 — MCP 답을 읽는 쪽의 문맥을 아낀다. */
function compact<T extends Record<string, unknown>>(value: T, keep: readonly string[] = []): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (keep.includes(key)) { out[key] = item; continue; }
    if (item === null || item === undefined || item === false || item === 0 || item === '') continue;
    if (Array.isArray(item) && !item.length) continue;
    out[key] = item;
  }
  return out as Partial<T>;
}

function worktreeView(tree: CheckedWorktree) {
  return compact(tree as unknown as Record<string, unknown>, ['path', 'branch']);
}

/** MCP 답에 싣는 저장소 하나 — 0 인 수·빈 목록·false 는 생략한다(없으면 없는 것이다). */
export function repositoryView(repo: CheckedRepository) {
  return compact({
    path: repo.path,
    project: repo.project,
    project_id: repo.project_id,
    leftovers: repo.leftovers,
    in_use: repo.in_use,
    unfinished: repo.unfinished,
    remote: repo.remote?.url ?? null,
    remote_not_reached: repo.remote_check.attempted && !repo.remote_check.ok ? (repo.remote_check.reason || 'failed') : null,
    last_fetch_at: repo.remote_check.attempted && repo.remote_check.ok ? null : repo.remote_check.last_fetch_at,
    main: worktreeView(repo.main),
    worktrees: repo.worktrees.map(worktreeView),
    worktrees_omitted: repo.worktrees_omitted,
    stash_count: repo.stash_count,
    stashes: repo.stashes,
    branches: repo.branches.map((branch) => compact(branch as unknown as Record<string, unknown>, ['name'])),
    branches_omitted: repo.branches_omitted,
    lfs_files_in_unpushed_commits: repo.lfs.unpushed_files,
    busy_sessions: repo.busy_sessions.map((ref) => compact(ref as unknown as Record<string, unknown>)),
    last_session: repo.last_session ? compact(repo.last_session as unknown as Record<string, unknown>) : null,
    errors: repo.errors,
  }, ['path', 'leftovers', 'main']);
}

export interface ProjectCheckViewOptions {
  /** 남은 것이 없는 저장소도 싣는다. 기본은 개수만. */
  include_clean?: boolean;
}

/** MCP 도구의 답 — Host 마다 상태와, 남은 것이 있는 저장소. */
export function accountCheckView(check: AccountProjectCheck, options: ProjectCheckViewOptions = {}) {
  return {
    checked_at: check.checked_at,
    hosts: check.hosts.map((host) => {
      const shown = host.repositories.filter((repo) => options.include_clean || repo.leftovers.length > 0);
      return compact({
        manager_id: host.manager_id,
        host: host.host,
        status: host.status,
        error: host.error,
        agent_manager_version: host.agent_manager_version,
        last_seen_at: host.status === 'checked' ? null : host.last_seen_at,
        duration_ms: host.duration_ms,
        remote_requested: host.status === 'checked' ? host.remote_requested : null,
        truncated: host.truncated,
        scope: host.scope,
        disks: host.disks.map((disk) => ({
          path: disk.path, ...(disk.home ? { home: true } : {}), free_gb: Math.floor(disk.free_bytes / 1024 ** 3), total_gb: Math.round(disk.total_bytes / 1024 ** 3),
        })),
        repositories_checked: host.repositories.length,
        repositories_clean: host.repositories.filter((repo) => !repo.leftovers.length).length,
        repositories_unfinished: host.repositories.filter((repo) => repo.unfinished).length,
        repositories_in_use: host.repositories.filter((repo) => repo.in_use).length,
        repositories: shown.map(repositoryView),
        skipped: host.skipped,
      }, ['manager_id', 'host', 'status', 'repositories']);
    }),
  };
}
