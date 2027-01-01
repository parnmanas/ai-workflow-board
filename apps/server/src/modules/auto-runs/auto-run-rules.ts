import type { AutoHostSighting, AutoHostTip, AutoSkipReason } from '../../entities/AutoProjectState';
import type { AutoRun } from '../../entities/AutoRun';
import { normalizeRepoUrl } from '../../common/build-artifact-options';
import { normalizeProjectCompletion } from '../../common/project-completion';
import { folderKey, inFolder } from '../agent-sessions/folder-path';
import type { CheckedRepository, CheckedWorktree, HostProjectCheck } from '../agent-sessions/project-check';

/**
 * 자동 개선 · 자동 QA 의 순수 규칙(docs/auto-runs.md) — 지금 이 프로젝트를 시작해도 되는가, 아니면 왜 건너뛰는가.
 * DB · 시계 · 호스트를 만지지 않는다. 모으는 일은 AutoRunObserverService, 시작하는 일은 AutoRunSchedulerService 다.
 *
 * 모르는 것은 "안 돌고 있음" 이나 "오래된 커밋" 으로 치지 않는다. 확인하지 못하면 시작하지 않고 그 까닭을 남긴다.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 연결이 끊긴 지 이만큼 안 된 호스트는 꺼진 것이 아니라 답하지 않는 것으로 본다(서버나 매니저가 다시 뜨는 중이다). */
export const HOST_SILENT_MS = 10 * MINUTE;
/**
 * 마지막으로 쓴 지 이만큼 안 된 세션이 있으면 아직 쓰는 중으로 본다. 터미널에서 연 세션은 매니저가 턴을 볼 수 없고 기록이 바뀐
 * 때만 안다 — 긴 명령 하나가 도는 동안은 기록이 멈춘다.
 */
export const RECENT_USE_MS = 2 * HOUR;
/** 막히거나 실패한 실행 뒤에는 최소 기간이 더 길어도 이만큼 지나면 한 번 다시 해 본다. */
export const RETRY_AFTER_MS = DAY;
/** 이만큼 이어서 막히거나 실패하면 되풀이되는 실패다 — 바로 알리고, 다시 최소 기간을 다 기다린다. */
export const REPEATED_FAILURES = 2;
/** 답하지 않는 호스트에 이 프로젝트가 없다고 확인한 것을 믿는 기간. */
const ABSENT_VALID_MS = 7 * DAY;
/** 자동 실행이 끝난 뒤 이만큼까지는 그 세션의 마지막 기록으로 본다. */
const OWN_SESSION_TAIL_MS = 5 * MINUTE;
const MAX_TIPS = 40;
/** 매니저가 한도 때문에 보지 않은 폴더(`SkippedFolder.reason`). */
const UNEXAMINED: ReadonlySet<string> = new Set(['time_budget', 'repo_limit']);
/**
 * 매니저는 세션을 열 때 폴더를 이 가운데 하나로 바꾸고, 둘 다 없으면 열지 않는다(agent-manager 의 session-workspace.ts). 기준
 * 브랜치가 다른 프로젝트를 열면 사람이 두고 간 브랜치가 바뀐다.
 */
const SESSION_BRANCHES: ReadonlySet<string> = new Set(['main', 'master']);

export interface RuleProject {
  id: string;
  name: string;
  repo_url: string;
  /** '' = main 이나 master. */
  default_branch: string;
  interval_hours: number;
}

export interface RuleAgent {
  id: string;
  name: string;
  cli: string;
  /** '' = CLI 의 기본값. */
  model: string;
  host_id: string;
  host_name: string;
  max_concurrent: number;
  /** 지금 도는 실행 수. */
  active: number;
  /** 이 호스트의 자리를 쥔 실행 수 — 다른 에이전트의 것도 센다. */
  host_active: number;
  /** 마지막으로 일을 시작한 때. null = 아직 없다. */
  last_start: number | null;
  rest_until: number | null;
  rest_code: string | null;
  rest_reason: string | null;
  /** 이 호스트와 CLI 로는 사람 없이 일할 수 없는 까닭(`UnattendedProblem`). */
  problem: string | null;
  /** 이 호스트의 프로젝트 폴더. */
  folder: string;
}

export interface RuleRun {
  status: string;
  outcome: string | null;
  /** 끝난 때(없으면 시작한 때). */
  at: number;
  agent_id: string;
  cli: string;
  /** null = 모른다(모델을 적기 전의 기록). */
  model: string | null;
}

export interface RuleCommit {
  at: number;
  sha: string;
  branch: string;
  /** 푸시하지 않은 커밋이면 그 호스트. */
  host: string;
  exact: boolean;
}

/** 자동 실행이 쓰던 세션 → 그 실행이 끝난 때. */
export type OwnSessions = ReadonlyMap<string, number>;

export const sessionKey = (managerId: string, cli: string, sessionId: string) => `${managerId}\n${cli}\n${sessionId}`;

export const sessionPath = (managerId: string, cli: string, sessionId: string) =>
  `/sessions/${encodeURIComponent(managerId)}/${encodeURIComponent(cli)}/${encodeURIComponent(sessionId)}`;

// ─── 호스트의 답 ──────────────────────────────────────────────────────────

/** answered: 방금 답했다 · silent: 켜져 있는데 답하지 않는다(모른다) · off: 꺼져 있다. */
export type HostState = 'answered' | 'silent' | 'off';

export function hostState(host: Pick<HostProjectCheck, 'status' | 'last_seen_at'>, now: number): HostState {
  if (host.status === 'checked') return 'answered';
  if (host.status !== 'offline') return 'silent';
  const seen = host.last_seen_at ? Date.parse(host.last_seen_at) : NaN;
  return Number.isFinite(seen) && now - seen < HOST_SILENT_MS ? 'silent' : 'off';
}

/** 저장소 주소의 비교 키 — `https://user@host/org/repo.git`, `git@host:org/repo` 가 같은 저장소다. */
export function remoteKey(url: string | null | undefined): string {
  const base = normalizeRepoUrl(url || '');
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(base);
  const path = scp && !/^[a-z]$/.test(scp[1]) ? `${scp[1]}/${scp[2]}` : base.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^[^/@]*@/, '');
  return path.replace(/^([^/:]+):\d+\//, '$1/').replace(/\/{2,}/g, '/');
}

/** 이 저장소가 그 프로젝트의 클론인가 — 등록된 폴더이거나 같은 원격이다. */
export function repositoryOf(repo: CheckedRepository, project: Pick<RuleProject, 'id' | 'repo_url'>, folder?: string): boolean {
  if (repo.project_id && repo.project_id === project.id) return true;
  if (folder && (folderKey(repo.path) === folderKey(folder) || inFolder(folder, repo.path))) return true;
  return !!project.repo_url && !!repo.remote?.url && remoteKey(repo.remote.url) === remoteKey(project.repo_url);
}

export function folderRepository(host: HostProjectCheck, folder: string): CheckedRepository | null {
  return host.repositories.find((repo) => folderKey(repo.path) === folderKey(folder))
    ?? host.repositories.find((repo) => inFolder(folder, repo.path)) ?? null;
}

/** 매니저가 시간 · 개수 한도로 그 폴더를 보지 못했으면 false — 없다고 확인한 것이 아니다. */
export function examined(host: Pick<HostProjectCheck, 'skipped'>, folder: string | undefined): boolean {
  return !folder || !host.skipped.some((item) => UNEXAMINED.has(item.reason) && folderKey(item.path) === folderKey(folder));
}

/** 기준 브랜치에 있는, 푸시하지 않은 커밋 수. */
export function unpushedOn(repo: CheckedRepository, branch: string): number {
  const trees = [repo.main, ...repo.worktrees].filter((tree) => tree.branch === branch);
  const checkedOut = Math.max(0, ...trees.map((tree) => Math.max(tree.ahead ?? 0, tree.unpushed_commits ?? 0)));
  const parked = Math.max(0, ...repo.branches.filter((item) => item.name === branch).map((item) => item.unpushed_commits));
  return Math.max(checkedOut, parked);
}

/** 이 프로젝트의 자동 실행이 커밋하는 브랜치. 저장소가 다른 브랜치에 있으면 null. */
export function workBranch(project: Pick<RuleProject, 'default_branch'>, current: string | null): string | null {
  if (!current) return null;
  if (project.default_branch) return current === project.default_branch ? current : null;
  return SESSION_BRANCHES.has(current) ? current : null;
}

/** `pr` 이면 매니저가 세션마다 worktree 를 만든다. push 하지 않는 프로젝트는 올릴 pull request 도 없다. */
export function sessionWorkflow(project: { use_pr?: unknown; completion_default?: unknown }): 'main' | 'pr' {
  return project.use_pr && normalizeProjectCompletion(project.completion_default) !== 'commit' ? 'pr' : 'main';
}

function time(value: string | null | undefined): number | null {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** 호스트와 서버의 시계가 이만큼 어긋나도 이 실행의 커밋으로 본다 — 시작하며 받아 온 남의 커밋은 최소 기간(1시간 이상)보다 오래됐다. */
const COMMIT_CLOCK_SLACK_MS = 30 * MINUTE;

export interface RunEnd {
  outcome: 'committed' | 'no_change' | 'blocked';
  /** 커밋했다고 알렸는데 폴더에는 새 커밋이 없다. */
  unfounded: boolean;
}

/**
 * 턴이 끝난 실행의 결과. 커밋했는지는 세션의 말이 아니라 폴더로 정한다 — 원격을 받아 오기만 해도 HEAD 는 움직이므로 커밋한 때를
 * 함께 본다. 폴더로 알 수 없으면(보지 못했다 · 커밋한 때를 모른다 · worktree 에서 일했다) 세션의 말을 따른다.
 */
export function runEnd(
  reported: string | null,
  folder: { head: string; last_commit_at: string | null } | null,
  run: { base_head: string; started_at: number; workflow: 'main' | 'pr' },
): RunEnd {
  if (reported === 'blocked') return { outcome: 'blocked', unfounded: false };
  const seen = folder?.head && run.base_head && run.workflow === 'main' ? folder : null;
  const moved = !!seen && seen.head !== run.base_head;
  const at = moved ? time(seen.last_commit_at) : null;
  const committed = !seen || (moved && at === null) ? null : at !== null && at >= run.started_at - COMMIT_CLOCK_SLACK_MS;
  if (committed || (committed === null && (reported === 'committed' || (!reported && moved)))) return { outcome: 'committed', unfounded: false };
  return { outcome: 'no_change', unfounded: reported === 'committed' };
}

/** 원격에 없는 커밋이 있는 브랜치 끝인가. 원격과 견줄 수 없으면(upstream 도 원격도 없다 · 상태를 못 읽었다) 그렇다고 본다. */
function holdsUnpushed(tree: CheckedWorktree): boolean {
  if ((tree.ahead ?? 0) > 0 || (tree.unpushed_commits ?? 0) > 0) return true;
  return tree.ahead === null && tree.unpushed_commits === null;
}

/**
 * 답한 호스트에서 이 프로젝트를 본 모습. 푸시하지 않은 커밋만 적는다 — 푸시한 커밋은 원격에서 읽는다. 커밋한 때를 알려 주지
 * 않는 매니저의 커밋은 처음 본 때로 세고, 그 때를 다음에도 이어 쓴다(`previous`).
 */
export function sightHost(
  host: HostProjectCheck,
  project: RuleProject,
  folder: string | undefined,
  previous: AutoHostSighting | null | undefined,
  now: number,
): AutoHostSighting {
  const checkedAt = host.checked_at ?? new Date(now).toISOString();
  const repos = host.repositories.filter((repo) => repositoryOf(repo, project, folder));
  if (!repos.length) {
    return { host: host.host, checked_at: checkedAt, present: false, path: folder ?? '', branch: '', head: '', unpushed: 0, tips: [] };
  }
  const known = new Map((previous?.tips ?? []).filter((tip) => tip.sha).map((tip) => [tip.sha, tip]));
  const tips = new Map<string, AutoHostTip>();
  const add = (sha: string, branch: string, committed: string | null | undefined) => {
    const seen = sha ? time(known.get(sha)?.at) : null;
    const at = time(committed);
    const tip: AutoHostTip = at !== null
      ? { sha, branch, at: new Date(Math.min(at, seen ?? now)).toISOString(), exact: true }
      : { sha, branch, at: new Date(seen ?? now).toISOString(), exact: false };
    const key = sha || `branch:${branch}`;
    if (!tips.has(key)) tips.set(key, tip);
  };
  for (const repo of repos) {
    for (const tree of [repo.main, ...repo.worktrees]) {
      if (!tree.head || tree.prunable || !holdsUnpushed(tree)) continue;
      add(tree.head, tree.branch ?? '', tree.last_commit_at);
    }
    for (const branch of repo.branches) if (branch.unpushed_commits > 0) add('', branch.name, branch.last_commit_at);
  }
  const home = (folder ? folderRepository(host, folder) : null) ?? repos[0];
  const branch = home.main.branch ?? '';
  const base = project.default_branch || (branch === 'master' ? 'master' : 'main');
  return {
    host: host.host,
    checked_at: checkedAt,
    present: true,
    path: home.path,
    branch,
    head: home.main.head,
    unpushed: Math.max(...repos.map((repo) => unpushedOn(repo, base))),
    tips: [...tips.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_TIPS),
  };
}

/** 원격과 모든 호스트를 통틀어 가장 새로운 커밋. */
export function latestCommit(
  remote: { at: number; sha: string; branch: string } | null,
  sightings: Record<string, AutoHostSighting> | null | undefined,
): RuleCommit | null {
  let latest: RuleCommit | null = remote ? { ...remote, host: '', exact: true } : null;
  for (const sighting of Object.values(sightings ?? {})) {
    for (const tip of sighting.tips) {
      const at = time(tip.at);
      if (at === null || (latest && at <= latest.at)) continue;
      latest = { at, sha: tip.sha, branch: tip.branch, host: sighting.host, exact: tip.exact };
    }
  }
  return latest;
}

// ─── 아직 때가 아니다 ─────────────────────────────────────────────────────

/** 끝에서부터 이어진 실패(막힘 포함) 수. `runs` 는 새것부터. */
export function failuresInRow(runs: readonly Pick<RuleRun, 'status' | 'outcome'>[]): number {
  let count = 0;
  for (const run of runs) {
    if (run.status !== 'failed' && run.outcome !== 'blocked') break;
    count += 1;
  }
  return count;
}

/** 마지막 실행 뒤 다시 해도 되는 때. */
export function nextAfterRun(last: RuleRun, failures: number, intervalMs: number): number {
  const missed = last.status === 'failed' || last.outcome === 'blocked';
  return last.at + (missed && failures < REPEATED_FAILURES ? Math.min(intervalMs, RETRY_AFTER_MS) : intervalMs);
}

/** 최소 기간 안이면 그 까닭 — 마지막 커밋과 마지막 실행 가운데 더 늦게 풀리는 쪽. */
export function notDueYet(
  commit: RuleCommit | null,
  lastRun: RuleRun | null,
  failures: number,
  intervalHours: number,
  now: number,
): AutoSkipReason | null {
  const intervalMs = intervalHours * HOUR;
  const commitDue = commit ? commit.at + intervalMs : 0;
  const runDue = lastRun ? nextAfterRun(lastRun, failures, intervalMs) : 0;
  if (Math.max(commitDue, runDue) <= now) return null;
  return commitDue >= runDue
    ? { code: 'recent_commit', until: new Date(commitDue).toISOString(), ...(commit?.host ? { host: commit.host } : {}), ...(commit?.branch ? { branch: commit.branch } : {}) }
    : { code: 'recent_run', until: new Date(runDue).toISOString() };
}

// ─── 돌고 있다 ────────────────────────────────────────────────────────────

/** 호스트의 답에서 본, 이 프로젝트를 지금 쓰고 있는 세션. `manual` 이면 턴 중인 것만 본다(사람이 알고 누른 것이다). */
export function usedOnHosts(
  hosts: readonly HostProjectCheck[],
  project: RuleProject,
  folders: ReadonlyMap<string, string>,
  own: OwnSessions,
  now: number,
  manual = false,
): AutoSkipReason | null {
  let recent: AutoSkipReason | null = null;
  for (const host of hosts) {
    if (host.status !== 'checked') continue;
    for (const repo of host.repositories) {
      if (!repositoryOf(repo, project, folders.get(host.manager_id))) continue;
      const busy = repo.busy_sessions[0];
      if (busy) {
        return {
          code: 'in_use', what: busy.cli === 'ticket' ? 'ticket' : 'session', host: host.host,
          ...(busy.title ? { title: busy.title } : {}),
          ...(busy.cli === 'ticket' ? {} : { path: sessionPath(host.manager_id, busy.cli, busy.session_id) }),
        };
      }
      const last = repo.last_session;
      const usedAt = time(last?.last_used_at);
      if (manual || recent || !last || usedAt === null || now - usedAt >= RECENT_USE_MS) continue;
      const finished = own.get(sessionKey(host.manager_id, last.cli, last.session_id));
      if (finished !== undefined && usedAt <= finished + OWN_SESSION_TAIL_MS) continue;
      recent = {
        code: 'in_use', what: 'recent_session', host: host.host, until: new Date(usedAt + RECENT_USE_MS).toISOString(),
        ...(last.title ? { title: last.title } : {}), path: sessionPath(host.manager_id, last.cli, last.session_id),
      };
    }
  }
  return recent;
}

/**
 * 켜져 있는데 답하지 않아 이 프로젝트가 거기서 도는지 알 수 없는 호스트. 폴더가 등록됐거나, 전에 거기서 봤거나, 아직 한 번도
 * 확인하지 못한 호스트만 막는다 — 없다고 확인한 호스트가 잠시 답하지 않는다고 모든 프로젝트를 세우지 않는다.
 */
export function silentHost(
  hosts: readonly HostProjectCheck[],
  folders: ReadonlyMap<string, string>,
  sightings: Record<string, AutoHostSighting> | null | undefined,
  now: number,
): AutoSkipReason | null {
  for (const host of hosts) {
    const state = hostState(host, now);
    if (state === 'answered' && !examined(host, folders.get(host.manager_id))) return { code: 'host_silent', host: host.host, detail: 'time_budget' };
    if (state !== 'silent') continue;
    const seen = sightings?.[host.manager_id];
    const absent = !folders.has(host.manager_id) && !!seen && !seen.present && now - (time(seen.checked_at) ?? 0) < ABSENT_VALID_MS;
    if (!absent) return { code: 'host_silent', host: host.host, ...(host.error ? { detail: host.error } : {}) };
  }
  return null;
}

// ─── 이 에이전트의 폴더에서 시작해도 되는가 ───────────────────────────────

/** 사람이나 다른 세션이 남긴, 커밋하지 않은 변경. `.awb/` 는 AWB 자신의 폴더라 세지 않는다. */
export function uncommittedChanges(tree: CheckedWorktree): { count: number; files: string[] } {
  const own = (file: string) => /^\.awb(?:\/|$)/.test(file);
  const untracked = tree.untracked - tree.untracked_files.filter(own).length;
  return {
    count: tree.staged + tree.unstaged + tree.conflicted + Math.max(0, untracked),
    files: [...new Set([...tree.staged_files, ...tree.unstaged_files, ...tree.untracked_files.filter((file) => !own(file))])].slice(0, 3),
  };
}

export function folderProblem(host: HostProjectCheck, project: RuleProject, folder: string): AutoSkipReason | null {
  const at = { host: host.host };
  const repo = folderRepository(host, folder);
  if (!repo) {
    const skipped = host.skipped.find((item) => folderKey(item.path) === folderKey(folder));
    return { code: 'repo_state', ...at, detail: skipped?.reason === 'not_git' || skipped?.reason === 'bare' ? skipped.reason : 'missing' };
  }
  const tree = repo.main;
  if (tree.error) return { code: 'repo_state', ...at, detail: 'unreadable' };
  if (tree.operation) return { code: 'repo_state', ...at, detail: 'operation', title: tree.operation };
  if (tree.detached || !tree.branch) return { code: 'repo_state', ...at, detail: 'detached' };
  if (!workBranch(project, tree.branch)) return { code: 'repo_state', ...at, detail: 'other_branch', branch: tree.branch };
  const changes = uncommittedChanges(tree);
  if (changes.count) return { code: 'dirty', ...at, count: changes.count, files: changes.files };
  if ((tree.ahead ?? 0) > 0 && (tree.behind ?? 0) > 0) return { code: 'repo_state', ...at, detail: 'diverged', branch: tree.branch };
  return null;
}

/** 다른 호스트의 같은 브랜치에 푸시하지 않은 커밋이 있으면 여기서 시작할 때 갈라진다. 꺼진 호스트는 마지막으로 본 모습으로 센다. */
export function unpushedElsewhere(project: RuleProject, hostId: string, sightings: Record<string, AutoHostSighting> | null | undefined): AutoSkipReason | null {
  if (!project.repo_url) return null;
  for (const [id, seen] of Object.entries(sightings ?? {})) {
    if (id !== hostId && seen.present && seen.unpushed > 0) return { code: 'unpushed_elsewhere', host: seen.host, count: seen.unpushed };
  }
  return null;
}

/** 이 프로젝트의 폴더나 홈 폴더가 있는 디스크가 모자란가. 디스크를 알려 주지 않는 매니저면 세션이 시작할 때 스스로 본다. */
export function lowDisk(host: HostProjectCheck, folder: string, minFreeGb: number): AutoSkipReason | null {
  const disks = host.disks.filter((disk) => disk.home || disk.folders.some((path) => folderKey(path) === folderKey(folder)));
  if (!disks.length) return null;
  const tightest = disks.reduce((a, b) => (b.free_bytes < a.free_bytes ? b : a));
  const freeGb = Math.floor(tightest.free_bytes / 1024 ** 3);
  return freeGb < minFreeGb ? { code: 'low_disk', host: host.host, count: freeGb } : null;
}

// ─── 결정 ─────────────────────────────────────────────────────────────────

export interface DecideInput {
  now: number;
  paused: boolean;
  minFreeGb: number;
  /** 한 호스트에서 동시에 돌 수. null = 제한 없음. */
  maxPerHost: number | null;
  project: RuleProject;
  /** 이 프로젝트를 맡을 에이전트가 하나도 켜져 있지 않은 까닭(`nobodyOn`). 켜진 것이 있으면 null. */
  nobody: AutoSkipReason | null;
  /** 이 프로젝트를 맡을 켜진 에이전트의 호스트. */
  agent_hosts: readonly string[];
  /** 그 가운데 이 프로젝트의 폴더가 있는 호스트의 에이전트. */
  agents: readonly RuleAgent[];
  /** `host` — 이어서 할 때가 됐지만 그 호스트의 자리가 나기를 기다린다. */
  activeRun: { status: string; until: number | null; host: string | null } | null;
  lastRun: RuleRun | null;
  failures: number;
  commit: RuleCommit | null;
  remoteError: string | null;
  /** 서버가 아는 진행 중인 일 — 세션 · 티켓 · 미션 · QA · 보안 · 액션. */
  activity: AutoSkipReason | null;
  /** 방금 모은 모든 호스트의 답. null 이면 아직 묻지 않았다. */
  hosts: readonly HostProjectCheck[] | null;
  /** host_id → 이 프로젝트의 등록된 폴더. */
  folders: ReadonlyMap<string, string>;
  sightings: Record<string, AutoHostSighting> | null;
  ownSessions: OwnSessions;
  /** 사람이 "지금 실행" 을 눌렀다 — 최소 기간만 넘어간다. */
  manual?: boolean;
}

export type Decision =
  | { start: true; agent: RuleAgent; base_head: string; branch: string }
  | { start: false; skip: AutoSkipReason | null; needs_hosts?: boolean };

const no = (skip: AutoSkipReason): Decision => ({ start: false, skip });

/**
 * 맡을 에이전트가 하나도 켜져 있지 않은 까닭. `own` — 이 프로젝트가 따로 고른 에이전트다. 그것을 쓸 수 없어도 공통 에이전트가 대신 맡지 않으므로,
 * 무엇을 다시 켜거나 골라야 하는지 적는다. 켜진 것이 있으면 null.
 */
export function nobodyOn(agents: ReadonlyArray<{ name: string; enabled: boolean }>, own: boolean): AutoSkipReason | null {
  if (agents.some((agent) => agent.enabled)) return null;
  if (!own) return { code: 'no_agent' };
  return agents.length ? { code: 'chosen_off', agent: agents.map((agent) => agent.name).join(', ') } : { code: 'chosen_gone' };
}

/** 화면에 보일 까닭을 고를 때, 시작에 더 가까웠던 에이전트의 것을 앞세운다. */
const CLOSENESS = ['host_offline', 'host_silent', 'repo_state', 'dirty', 'unpushed_elsewhere', 'low_disk'];

/** 싼 것부터 본다. 호스트에 물어야 알 수 있는 데까지 오면 `needs_hosts` 로 돌려준다. */
export function decide(input: DecideInput): Decision {
  const { now, project } = input;
  if (input.activeRun) {
    const { status, until, host } = input.activeRun;
    return no({ code: status === 'waiting' ? 'run_waiting' : 'running', ...(host ? { host } : until ? { until: new Date(until).toISOString() } : {}) });
  }
  if (input.paused) return no({ code: 'paused' });
  if (input.nobody) return no(input.nobody);
  if (project.default_branch && !SESSION_BRANCHES.has(project.default_branch)) return no({ code: 'base_branch', branch: project.default_branch });
  if (!input.agents.length) {
    const host = [...new Set(input.agent_hosts)].filter(Boolean).join(', ');
    return no({ code: 'no_folder', ...(host ? { host } : {}) });
  }
  const agents = input.agents.filter((agent) => !agent.problem);
  if (!agents.length) {
    const [agent] = input.agents;
    return no({ code: 'agent_unusable', agent: agent.name, host: agent.host_name, what: agent.problem! });
  }
  if (!input.manual) {
    const waiting = notDueYet(input.commit, input.lastRun, input.failures, project.interval_hours, now);
    if (waiting) return no(waiting);
  }
  if (input.activity) return no(input.activity);

  const rested = agents.filter((agent) => !agent.rest_until || agent.rest_until <= now);
  if (!rested.length) {
    const soonest = agents.reduce((a, b) => ((b.rest_until ?? 0) < (a.rest_until ?? 0) ? b : a));
    return no({ code: 'agent_resting', agent: soonest.name, until: new Date(soonest.rest_until!).toISOString(), what: soonest.rest_code ?? 'limit', ...(soonest.rest_reason ? { detail: soonest.rest_reason } : {}) });
  }
  const free = rested.filter((agent) => agent.active < agent.max_concurrent);
  if (!free.length) return no({ code: 'no_slot', agent: rested[0].name });
  const { maxPerHost } = input;
  const roomy = free.filter((agent) => maxPerHost === null || agent.host_active < maxPerHost);
  if (!roomy.length) return no({ code: 'host_full', host: free[0].host_name, count: maxPerHost! });

  if (input.remoteError) return no({ code: 'remote_unreadable', detail: input.remoteError });
  if (!input.hosts) return { start: false, skip: null, needs_hosts: true };
  const silent = silentHost(input.hosts, input.folders, input.sightings, now);
  if (silent) return no(silent);
  const used = usedOnHosts(input.hosts, project, input.folders, input.ownSessions, now, input.manual);
  if (used) return no(used);

  const ready: Array<{ agent: RuleAgent; base_head: string; branch: string }> = [];
  let closest: AutoSkipReason | null = null;
  for (const agent of roomy) {
    const host = input.hosts.find((item) => item.manager_id === agent.host_id);
    const problem: AutoSkipReason | null = !host || host.status !== 'checked'
      ? { code: 'host_offline', host: agent.host_name }
      : folderProblem(host, project, agent.folder)
        ?? unpushedElsewhere(project, agent.host_id, input.sightings)
        ?? lowDisk(host, agent.folder, input.minFreeGb);
    if (!problem) {
      const { main } = folderRepository(host!, agent.folder)!;
      ready.push({ agent, base_head: main.head, branch: main.branch! });
    } else if (!closest || CLOSENESS.indexOf(problem.code) > CLOSENESS.indexOf(closest.code)) closest = problem;
  }
  if (!ready.length) return no(closest!);
  const agent = nextAgent(ready.map((item) => item.agent), input.lastRun);
  return { start: true, ...ready.find((item) => item.agent === agent)! };
}

/**
 * 지금 맡을 수 있는 에이전트 가운데 이번 차례 — 이 프로젝트를 지난번에 하지 않은 쪽, 그 가운데 지난번과 다른 모델, 마지막으로 일을
 * 시작한 지 오래된 쪽 순이다. 맡을 수 없는 쪽(꺼짐 · 쉬는 중 · 자리 없음)은 여기 오지 않으므로 그 차례를 기다리지 않는다.
 */
export function nextAgent<T extends Pick<RuleAgent, 'id' | 'cli' | 'model' | 'last_start'>>(able: readonly T[], last: Pick<RuleRun, 'agent_id' | 'cli' | 'model'> | null): T {
  const repeats = (agent: T): number => {
    if (!last) return 0;
    if (agent.id === last.agent_id) return 2;
    return agent.cli === last.cli && (last.model === null || agent.model === last.model) ? 1 : 0;
  };
  return [...able].sort((a, b) => repeats(a) - repeats(b) || (a.last_start ?? 0) - (b.last_start ?? 0))[0];
}

/** 차례 — 한 번도 돌지 않은 것, 오래전에 돈 것, 커밋이 오래된 것 순. */
export function inTurn<T extends { name: string; last_run_at: number | null; last_commit_at: number | null }>(projects: readonly T[]): T[] {
  return [...projects].sort((a, b) => (a.last_run_at ?? 0) - (b.last_run_at ?? 0)
    || (a.last_commit_at ?? 0) - (b.last_commit_at ?? 0)
    || a.name.localeCompare(b.name));
}

// ─── 자리 ─────────────────────────────────────────────────────────────────

/** 비어 있는 가장 앞자리. 다 찼으면 null — 같은 것을 본 두 점검은 같은 자리를 고르고, 유일 인덱스가 하나만 남긴다. */
export function freeSlot(taken: readonly number[], max: number): number | null {
  if (taken.length >= max) return null;
  const used = new Set(taken);
  let slot = 0;
  while (used.has(slot)) slot += 1;
  return slot;
}

/** 자리를 쥐는 값(`slot_lock` · `host_lock`) — `에이전트나 호스트의 id#자리 번호`. */
const lockOf = (id: string, slot: number) => `${id}#${slot}`;

const slotNumbers = (locks: ReadonlyArray<string | null>): number[] => locks.flatMap((lock) => {
  const match = /#(\d+)$/.exec(lock ?? '');
  return match ? [Number(match[1])] : [];
});

/** 에이전트의 빈자리. 다 찼으면 null. */
export function agentSlot(active: ReadonlyArray<Pick<AutoRun, 'agent_id' | 'slot_lock'>>, agentId: string, max: number): { slot_lock: string } | null {
  const slot = freeSlot(slotNumbers(active.filter((run) => run.agent_id === agentId).map((run) => run.slot_lock)), max);
  return slot === null ? null : { slot_lock: lockOf(agentId, slot) };
}

type OnHost = Pick<AutoRun, 'manager_id' | 'status' | 'host_lock'>;

/** 이 호스트의 자리를 차지한 실행. 기다리며 자리를 내놓은 실행은 빠진다 — 그 호스트에서 하는 일이 없다. */
export function runsOnHost<T extends OnHost>(active: readonly T[], hostId: string): T[] {
  return active.filter((run) => run.manager_id === hostId && (run.status !== 'waiting' || !!run.host_lock));
}

/**
 * 호스트의 빈자리. 다 찼으면 null 이고, 동시에 돌 수를 정하지 않았으면 쥘 자리가 없다. 그 수를 정하기 전에 시작한 실행은 번호 없이
 * 돌므로 그만큼 자리를 줄여서 센다 — 남은 번호는 모두 줄인 수보다 작아, 유일 인덱스가 전체 수를 지킨다.
 */
export function hostPlace(active: readonly OnHost[], hostId: string, max: number | null): { host_lock: string | null } | null {
  if (max === null) return { host_lock: null };
  const there = runsOnHost(active, hostId);
  const taken = slotNumbers(there.map((run) => run.host_lock));
  const place = freeSlot(taken, max - (there.length - taken.length));
  return place === null ? null : { host_lock: lockOf(hostId, place) };
}
