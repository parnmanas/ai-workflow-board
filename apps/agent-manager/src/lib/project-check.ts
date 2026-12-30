// Project check — what is left unfinished in this host's project repositories
// (docs/project-check.md). The server asks for it over the agent-session
// reverse RPC (`project_check`), and `awb-agent-manager project-check` prints
// the same result on the host.
//
// Scope: the project folders AWB registered for this host (sent by the server)
// plus the git repositories that recent sessions on this host worked in. A
// folder inside a repository resolves to that repository, and every linked
// worktree is inspected with it.
//
// Read-only by contract: every git call runs with `--no-optional-locks` (a
// plain `git status` would rewrite the index), nothing is checked out, pruned
// or cleaned, and nothing is fetched. To know whether a clone is behind, the
// check asks the remote for its branch tips (`git ls-remote`), which writes
// nothing. A fetch was tried first and dropped: on a clone months behind it
// ran past any sane timeout and each interrupted run left a temporary pack of
// several hundred MB in `.git/objects/pack`. All work is bounded: a timeout
// per git call, a deadline for the whole run, and caps on every list.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, realpath, rename, stat, statfs, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { AGENT_MANAGER_HOME } from './constants.js';

export const PROJECT_CHECK_VERSION = 1;
/** Sessions used within this many days contribute their working folder. */
export const DEFAULT_SESSION_DAYS = 30;
const DEFAULT_DEADLINE_MS = 110_000;
const DEFAULT_MAX_REPOS = 60;
const MAX_SESSION_FOLDERS = 300;
const MAX_FILE_EXAMPLES = 4;
const MAX_PATH_CHARS = 160;
const MAX_BRANCHES = 8;
const MAX_BRANCH_PROBES = 40;
const MAX_WORKTREES = 12;
const MAX_STASH_EXAMPLES = 3;
const MAX_ERRORS = 4;
const REPO_CONCURRENCY = 3;
const RESOLVE_CONCURRENCY = 8;
const STATUS_TIMEOUT_MS = 20_000;
const REMOTE_TIMEOUT_MS = 15_000;
const QUICK_TIMEOUT_MS = 8_000;
const DISK_TIMEOUT_MS = 3_000;
const STATUS_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_BYTES = 512 * 1024;

export interface ProjectCheckFolderInput {
  path: string;
  project_id?: string;
  project?: string;
}

export interface ProjectCheckSessionInput {
  cli: string;
  session_id: string;
  cwd: string;
  title?: string;
  /** ISO time the session was last used. */
  updated_at?: string;
  /** A turn (or a decision inside one) is running right now. */
  busy?: boolean;
}

export interface GitResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** stdout was cut at the byte cap. */
  truncated?: boolean;
}

export type GitRunner = (
  cwd: string,
  args: string[],
  options?: { timeoutMs?: number; maxBytes?: number; stdin?: string },
) => Promise<GitResult>;

export interface ProjectCheckOptions {
  /** Project folders AWB registered for this host. */
  folders?: ProjectCheckFolderInput[];
  /** Sessions known on this host; their working folders are checked when they are git repositories. */
  sessions?: ProjectCheckSessionInput[];
  /** Ask each repository's remote for its branch tips so ahead/behind is current. Default true. */
  remote?: boolean;
  /**
   * Ticket worktrees (`<clone>/.awb/wt/<slug>`) an AWB-managed run is working in right now.
   * Their repository counts as in use, like one with a session mid-turn.
   */
  activeWorktreeSlugs?: string[];
  sessionDays?: number;
  deadlineMs?: number;
  maxRepos?: number;
  now?: number;
  /** Test seam. */
  runGit?: GitRunner;
  platform?: NodeJS.Platform;
}

export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect' | 'am';

export interface WorktreeState {
  path: string;
  /** null when HEAD is detached. */
  branch: string | null;
  detached: boolean;
  head: string;
  /** When the checked-out commit was made (committer date), pushed or not. */
  last_commit_at?: string | null;
  upstream: string | null;
  /** The upstream is configured but its remote-tracking ref no longer exists. */
  upstream_gone: boolean;
  ahead: number | null;
  /** null with `remote_unfetched`: the remote is ahead by an unknown number of commits. */
  behind: number | null;
  /** ahead/behind was verified against the remote's branch tip just now, not the last fetch. */
  remote_checked?: boolean;
  /** The remote branch holds commits this clone has not fetched. */
  remote_unfetched?: boolean;
  /**
   * Commits that exist nowhere else: for a branch without a usable upstream,
   * the ones on no remote; for a detached HEAD, the ones on no branch, remote
   * or tag. null when unknown (or the repository has no remote).
   */
  unpushed_commits: number | null;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  staged_files: string[];
  unstaged_files: string[];
  untracked_files: string[];
  operation: GitOperation | null;
  locked?: boolean;
  /** The worktree folder is gone; only its record is left. */
  prunable?: boolean;
  /** An AWB ticket worktree (`.awb/wt/<ticket>`), created and removed with its ticket. */
  managed?: boolean;
  /** Why the state could not be read (timeout, git error). */
  error?: string;
}

export interface BranchLeftover {
  name: string;
  upstream: string | null;
  upstream_gone: boolean;
  /** Commits not pushed: ahead of the upstream, or on no remote at all. */
  unpushed_commits: number;
  last_commit_at: string | null;
}

export type LeftoverCode =
  | 'uncommitted'
  | 'untracked'
  | 'unpushed'
  | 'behind'
  | 'stash'
  | 'worktree'
  | 'detached'
  | 'operation'
  | 'branch'
  | 'unreadable';

export interface RepoSessionRef {
  cli: string;
  session_id: string;
  title: string;
  cwd: string;
  last_used_at: string | null;
}

export interface RepoCheck {
  /** Main worktree of the repository. */
  path: string;
  sources: Array<'project' | 'session'>;
  project_id?: string;
  project?: string;
  /** Remote the checked-out branch tracks (else origin). Credentials in the URL are masked. */
  remote: { name: string; url: string } | null;
  remote_count: number;
  /** Whether the remote was asked for its branch tips (`git ls-remote`; nothing is fetched). */
  remote_check: {
    attempted: boolean;
    ok?: boolean;
    /** Why the remote was not asked, or why asking failed (auth, network, timeout …). */
    reason?: string;
    /** When this clone last fetched (FETCH_HEAD), if known — ahead/behind dates from then when the remote was not reached. */
    last_fetch_at: string | null;
  };
  main: WorktreeState;
  /** Linked worktrees. */
  worktrees: WorktreeState[];
  worktrees_omitted: number;
  stash_count: number;
  stashes: string[];
  /** Local branches checked out nowhere that still hold unpushed commits. */
  branches: BranchLeftover[];
  branches_omitted: number;
  lfs: { tracked: boolean; unpushed_files: number | null; examples: string[] };
  /** Sessions with a running turn whose working folder is in this repository (cli `ticket`: an AWB ticket run in its worktree). */
  busy_sessions: RepoSessionRef[];
  /** The session that most recently used this repository. */
  last_session: RepoSessionRef | null;
  /** What is left: see `LeftoverCode`. `behind` alone is not unfinished work. */
  leftovers: LeftoverCode[];
  errors: string[];
  duration_ms: number;
}

/** Free space of one disk that holds a registered project folder or the home folder. */
export interface DiskSpace {
  /** One folder on it. */
  path: string;
  /** The home folder is on this disk — sessions keep their caches and work copies there. */
  home: boolean;
  /** The registered project folders on it. */
  folders: string[];
  /** Available to this user. */
  free_bytes: number;
  total_bytes: number;
}

export interface ProjectCheckSkipped {
  path: string;
  project_id?: string;
  project?: string;
  reason: 'missing' | 'not_git' | 'bare' | 'time_budget' | 'repo_limit';
}

export interface ProjectCheckResult {
  version: number;
  checked_at: string;
  duration_ms: number;
  /** null: git is not installed (or not on the manager's PATH). */
  git_version: string | null;
  remote_requested: boolean;
  scope: {
    project_folders: number;
    session_folders: number;
    session_days: number;
  };
  disks: DiskSpace[];
  repositories: RepoCheck[];
  skipped: ProjectCheckSkipped[];
  /** Some repositories were left out by the time budget or the repository cap. */
  truncated: boolean;
}

// ─── Secrets ─────────────────────────────────────────────────────────────

const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  [/\b(gh[pousr]_)[A-Za-z0-9]{16,}/g, '$1<redacted>'],
  [/\b(github_pat_)[A-Za-z0-9_]{16,}/g, '$1<redacted>'],
  [/\b(glpat-)[A-Za-z0-9_-]{12,}/g, '$1<redacted>'],
  [/\b(xox[abprs]-)[A-Za-z0-9-]{8,}/g, '$1<redacted>'],
  [/\b(sk-(?:ant-)?)[A-Za-z0-9_-]{16,}/g, '$1<redacted>'],
  [/\b(AKIA)[0-9A-Z]{16}\b/g, '$1<redacted>'],
  [/(Bearer\s+)[^\s"'`]+/gi, '$1<redacted>'],
  // user:password@ or token@ inside any URL in free text.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@'],
];

/** Mask tokens and URL credentials in free text (git errors, stash subjects, paths). */
export function redactText(text: string): string {
  let out = String(text ?? '');
  for (const [pattern, replacement] of TOKEN_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * A remote URL without its secrets. `https://user:token@host/x` and
 * `https://token@host/x` become `https://***@host/x` (the marker says a
 * credential is embedded), the query and fragment are dropped, and an ssh
 * login name (`git@host:x`, `ssh://git@host/x`) stays — it is not a secret.
 */
export function redactRemoteUrl(url: string): string {
  const raw = String(url ?? '').trim();
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(raw);
  if (!match) {
    // scp-like `user@host:path` cannot carry a password; still mask stray tokens.
    return redactText(raw.replace(/[?#].*$/, ''));
  }
  const scheme = match[1].toLowerCase();
  let authority = match[2];
  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = authority.slice(0, at);
    const host = authority.slice(at + 1);
    const sshLogin = /ssh/.test(scheme) && /^[A-Za-z0-9._-]{1,32}$/.test(userinfo);
    authority = sshLogin ? `${userinfo}@${host}` : `***@${host}`;
  }
  // The authority is already safe; masking it again would hide the ssh login name.
  return `${scheme}://${authority}${redactText(match[3])}`;
}

// ─── Parsing ─────────────────────────────────────────────────────────────

function clipPath(path: string): string {
  const clean = redactText(path);
  return clean.length <= MAX_PATH_CHARS ? clean : `…${clean.slice(-(MAX_PATH_CHARS - 1))}`;
}

export interface ParsedStatus {
  /** '(initial)' before the first commit. */
  oid: string;
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  upstream_gone: boolean;
  ahead: number | null;
  behind: number | null;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  staged_files: string[];
  unstaged_files: string[];
  untracked_files: string[];
}

/** Path of a porcelain-v2 entry: everything after its fixed fields. */
function entryPath(entry: string, fields: number): string {
  let index = 0;
  for (let i = 0; i < fields; i += 1) {
    index = entry.indexOf(' ', index);
    if (index < 0) return '';
    index += 1;
  }
  return entry.slice(index);
}

/** Parse `git status --porcelain=v2 --branch -z`. */
export function parseStatusPorcelainV2(output: string): ParsedStatus {
  const parsed: ParsedStatus = {
    oid: '', branch: null, detached: false, upstream: null, upstream_gone: false, ahead: null, behind: null,
    staged: 0, unstaged: 0, untracked: 0, conflicted: 0, staged_files: [], unstaged_files: [], untracked_files: [],
  };
  const keep = (list: string[], path: string) => {
    if (path && list.length < MAX_FILE_EXAMPLES) list.push(clipPath(path));
  };
  const entries = output.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.startsWith('# ')) {
      const [, key, ...rest] = entry.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') parsed.oid = value;
      else if (key === 'branch.head') {
        parsed.detached = value === '(detached)';
        parsed.branch = parsed.detached ? null : value;
      } else if (key === 'branch.upstream') parsed.upstream = value;
      else if (key === 'branch.ab') {
        const ab = /^\+(\d+) -(\d+)$/.exec(value);
        if (ab) {
          parsed.ahead = Number(ab[1]);
          parsed.behind = Number(ab[2]);
        }
      }
      continue;
    }
    const type = entry[0];
    if (type === '?') {
      parsed.untracked += 1;
      keep(parsed.untracked_files, entry.slice(2));
      continue;
    }
    if (type === '!') continue;
    if (type === 'u') {
      parsed.conflicted += 1;
      keep(parsed.unstaged_files, entryPath(entry, 10));
      continue;
    }
    if (type !== '1' && type !== '2') continue;
    const xy = entry.slice(2, 4);
    const path = entryPath(entry, type === '1' ? 8 : 9);
    // A rename/copy carries its original path as the next NUL-terminated field.
    if (type === '2') i += 1;
    if (xy[0] !== '.') {
      parsed.staged += 1;
      keep(parsed.staged_files, path);
    }
    if (xy[1] !== '.') {
      parsed.unstaged += 1;
      keep(parsed.unstaged_files, path);
    }
  }
  // An upstream with no ahead/behind line: its remote-tracking ref is gone.
  parsed.upstream_gone = !!parsed.upstream && parsed.ahead === null;
  return parsed;
}

export interface ParsedWorktree {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

/**
 * Git prints paths with `/` even on Windows (`D:/Repository/game`). Hand them back in the host's own
 * form (`D:\Repository\game`) so they read like — and compare equal to — the registered project
 * folders and session working folders.
 */
export function hostPath(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' && path ? win32.normalize(path) : path;
}

/** Parse `git worktree list --porcelain`. The first entry is the main worktree. */
export function parseWorktreeList(output: string): ParsedWorktree[] {
  const list: ParsedWorktree[] = [];
  let current: ParsedWorktree | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: '', branch: null, detached: false, bare: false, locked: false, prunable: false };
      list.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith('HEAD ')) current.head = line.slice(5);
    else if (line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'detached') current.detached = true;
    else if (line === 'bare') current.bare = true;
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
  }
  return list;
}

export interface ParsedBranch {
  name: string;
  head: string;
  upstream: string | null;
  upstream_gone: boolean;
  ahead: number;
  behind: number;
  committed_at: number | null;
}

/** `git for-each-ref` format read by `parseBranchRefs` (NUL between fields). */
export const BRANCH_REF_FORMAT = '%(refname:short)%00%(objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)';

export function parseBranchRefs(output: string): ParsedBranch[] {
  const branches: ParsedBranch[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const [name, head, upstream, track, date] = line.split('\0');
    if (!name) continue;
    const ahead = /ahead (\d+)/.exec(track || '');
    const behind = /behind (\d+)/.exec(track || '');
    const committed = Number(date);
    branches.push({
      name,
      head: head || '',
      upstream: upstream || null,
      upstream_gone: (track || '').trim() === 'gone',
      ahead: ahead ? Number(ahead[1]) : 0,
      behind: behind ? Number(behind[1]) : 0,
      committed_at: Number.isFinite(committed) && committed > 0 ? committed * 1000 : null,
    });
  }
  return branches;
}

/**
 * Is `child` the folder `parent` or inside it? Separators and a trailing slash
 * do not matter; Windows paths compare case-insensitively.
 */
export function isInsideFolder(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(parent) || parent.startsWith('\\\\');
  const norm = (value: string) => {
    let out = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (windows) out = out.toLowerCase();
    return out;
  };
  const c = norm(child);
  const p = norm(parent);
  if (!p) return false;
  return c === p || c.startsWith(`${p}/`);
}

// ─── What counts as left over ────────────────────────────────────────────

/** `<clone>/.awb/wt/<slug>` → slug: the worktree AWB cut for a ticket (worktree-manager.ts). */
export function managedWorktreeSlug(path: string): string | null {
  const match = /[\\/]\.awb[\\/]wt[\\/]([^\\/]+)[\\/]*$/.exec(String(path || ''));
  return match ? match[1] : null;
}

/** A linked worktree counts when it holds work that exists nowhere else. */
export function worktreeHasLeftover(tree: WorktreeState): boolean {
  if (tree.prunable) return false;
  return tree.staged + tree.unstaged + tree.untracked + tree.conflicted > 0
    || (tree.ahead ?? 0) > 0
    || (tree.unpushed_commits ?? 0) > 0
    || tree.operation !== null;
}

/**
 * The leftover codes of one repository. `behind` (a clone that only needs a
 * pull) is listed but is not unfinished work — see `hasUnfinishedWork`.
 */
export function leftoversOf(repo: Pick<RepoCheck, 'main' | 'worktrees' | 'stash_count' | 'branches'>): LeftoverCode[] {
  const codes: LeftoverCode[] = [];
  const main = repo.main;
  if (main.error) codes.push('unreadable');
  if (main.staged + main.unstaged + main.conflicted > 0) codes.push('uncommitted');
  if (main.untracked > 0) codes.push('untracked');
  if ((main.ahead ?? 0) > 0 || (main.unpushed_commits ?? 0) > 0) codes.push('unpushed');
  if ((main.behind ?? 0) > 0 || main.remote_unfetched) codes.push('behind');
  if (repo.stash_count > 0) codes.push('stash');
  if (repo.worktrees.some(worktreeHasLeftover)) codes.push('worktree');
  if (main.detached) codes.push('detached');
  if (main.operation || repo.worktrees.some((tree) => tree.operation)) codes.push('operation');
  if (repo.branches.length) codes.push('branch');
  return codes;
}

/** Unfinished work = anything left other than a clone that is merely behind. */
export function hasUnfinishedWork(leftovers: readonly LeftoverCode[]): boolean {
  return leftovers.some((code) => code !== 'behind');
}

// ─── git ─────────────────────────────────────────────────────────────────

/** Environment for a check's git calls: never prompts, never takes optional locks, plain C messages. */
export function projectCheckGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  // A caller inside a git hook would otherwise redirect every call to its repository.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'SSH_ASKPASS']) delete env[key];
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ASKPASS = '';
  env.GCM_INTERACTIVE = 'never';
  env.SSH_ASKPASS_REQUIRE = 'never';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  return env;
}

const defaultRunGit: GitRunner = (cwd, args, options = {}) => new Promise<GitResult>((resolveResult) => {
  const timeoutMs = Math.max(1, options.timeoutMs ?? QUICK_TIMEOUT_MS);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const posix = process.platform !== 'win32';
  let child: ChildProcess;
  try {
    child = spawn('git', ['--no-optional-locks', '-C', cwd, ...args], {
      env: projectCheckGitEnv(),
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Own session on POSIX: no controlling terminal for ssh to prompt on,
      // and the whole group (ssh, remote helpers) can be signalled on timeout.
      detached: posix,
    });
  } catch (err: any) {
    resolveResult({ ok: false, code: null, stdout: '', stderr: String(err?.message ?? err), timedOut: false });
    return;
  }
  const out: Buffer[] = [];
  let outBytes = 0;
  let stderr = '';
  let truncated = false;
  let timedOut = false;
  let settled = false;
  const signal = (name: NodeJS.Signals) => {
    try {
      if (posix && child.pid) process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      // already gone
    }
  };
  let hardKill: NodeJS.Timeout | null = null;
  const stop = () => {
    // SIGTERM first: git removes its lock files and temporary packs on it.
    signal('SIGTERM');
    hardKill = setTimeout(() => signal('SIGKILL'), 3_000);
    hardKill.unref?.();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  timer.unref?.();
  const finish = (code: number | null, error?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (hardKill) clearTimeout(hardKill);
    resolveResult({
      ok: code === 0 && !timedOut,
      code,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: error ? `${stderr}${error}` : stderr,
      timedOut,
      ...(truncated ? { truncated: true } : {}),
    });
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    if (truncated) return;
    if (outBytes + chunk.length > maxBytes) {
      out.push(chunk.subarray(0, Math.max(0, maxBytes - outBytes)));
      outBytes = maxBytes;
      truncated = true;
      stop();
      return;
    }
    out.push(chunk);
    outBytes += chunk.length;
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < 4_000) stderr += chunk.toString('utf8');
  });
  child.on('error', (err) => finish(null, String(err?.message ?? err)));
  child.on('close', (code) => finish(code));
  if (options.stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.stdin);
  }
});

function gitError(result: GitResult, what: string): string {
  if (result.timedOut) return `${what} timed out`;
  const line = redactText(result.stderr).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-1)[0] || `exit ${result.code}`;
  return `${what} failed: ${line.slice(0, 200)}`;
}

/** Short reason the remote could not be asked — the operator needs the class, not git's transcript. */
export function remoteFailureReason(result: GitResult): string {
  if (result.timedOut) return 'timeout';
  const text = result.stderr.toLowerCase();
  if (/could not read (username|password)|authentication failed|permission denied|terminal prompts disabled|access denied|invalid credentials|401|403/.test(text)) return 'auth';
  if (/could not resolve host|network is unreachable|connection (timed out|refused|reset)|failed to connect|no route to host|temporary failure/.test(text)) return 'network';
  if (/repository .* not found|does not appear to be a git repository|not found/.test(text)) return 'remote_missing';
  if (/host key verification failed/.test(text)) return 'host_key';
  return gitError(result, 'ls-remote').replace(/^ls-remote failed: /, '');
}

/** Parse `git ls-remote --heads`: branch name → commit id. */
export function parseRemoteHeads(output: string): Map<string, string> {
  const heads = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([0-9a-f]{40,64})\s+refs\/heads\/(.+)$/.exec(line.trim());
    if (match) heads.set(match[2], match[1]);
  }
  return heads;
}

async function pathKind(path: string): Promise<'dir' | 'file' | null> {
  try {
    const info = await stat(path);
    return info.isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
}

/** The git dir of one worktree, without spawning git: `.git` is a folder, or a `gitdir:` pointer file. */
async function gitDirOf(worktree: string): Promise<string | null> {
  const dotGit = join(worktree, '.git');
  const kind = await pathKind(dotGit);
  if (kind === 'dir') return dotGit;
  if (kind !== 'file') return null;
  try {
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8'));
    if (!pointer) return null;
    const target = pointer[1].trim();
    return isAbsolute(target) ? target : resolve(worktree, target);
  } catch {
    return null;
  }
}

/** An operation git left half-done in this worktree — read from its marker files. */
export async function operationInProgress(gitDir: string | null): Promise<GitOperation | null> {
  if (!gitDir) return null;
  const has = async (name: string) => (await pathKind(join(gitDir, name))) !== null;
  if (await has('rebase-merge')) return 'rebase';
  if (await has('rebase-apply')) return (await has(join('rebase-apply', 'applying'))) ? 'am' : 'rebase';
  if (await has('MERGE_HEAD')) return 'merge';
  if (await has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (await has('REVERT_HEAD')) return 'revert';
  if (await has('BISECT_LOG')) return 'bisect';
  return null;
}

/**
 * Free space of the disks behind these folders, one entry per disk. A folder that is missing or does
 * not answer in time (a hung network mount) is left out.
 */
export async function diskSpace(folders: readonly string[], home: string = homedir()): Promise<DiskSpace[]> {
  const within = async <T>(work: Promise<T>): Promise<T | null> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((done) => { timer = setTimeout(() => done(null), DISK_TIMEOUT_MS); });
    try {
      return await Promise.race([work, late]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const disks = new Map<number, DiskSpace>();
  for (const [path, isHome] of [[home, true], ...folders.map((folder) => [folder, false])] as Array<[string, boolean]>) {
    const info = await within(stat(path));
    if (!info) continue;
    let disk = disks.get(info.dev);
    if (!disk) {
      const space = await within(statfs(path));
      if (!space) continue;
      disk = { path, home: false, folders: [], free_bytes: space.bavail * space.bsize, total_bytes: space.blocks * space.bsize };
      disks.set(info.dev, disk);
    }
    if (isHome) disk.home = true;
    else disk.folders.push(path);
  }
  return [...disks.values()];
}

async function pool<T, R>(items: readonly T[], size: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

interface Candidate {
  /** Folder as given (registered path or session cwd). */
  folder: string;
  project_id?: string;
  project?: string;
  fromProject: boolean;
  sessions: ProjectCheckSessionInput[];
}

interface RepoPlan {
  commonDir: string;
  /** A folder inside the repository to run git from. */
  entry: string;
  project_id?: string;
  project?: string;
  fromProject: boolean;
  fromSession: boolean;
  sessions: ProjectCheckSessionInput[];
  lastUsed: number;
}

function sessionRef(session: ProjectCheckSessionInput): RepoSessionRef {
  return {
    cli: session.cli,
    session_id: session.session_id,
    title: redactText(String(session.title || '')).slice(0, 120),
    cwd: session.cwd,
    last_used_at: session.updated_at || null,
  };
}

function emptyState(path: string): WorktreeState {
  return {
    path, branch: null, detached: false, head: '', upstream: null, upstream_gone: false, ahead: null, behind: null,
    unpushed_commits: null, staged: 0, unstaged: 0, untracked: 0, conflicted: 0,
    staged_files: [], unstaged_files: [], untracked_files: [], operation: null,
  };
}

interface RemoteTips {
  name: string;
  /** Branch name → commit id on the remote right now. */
  heads: Map<string, string>;
}

class Check {
  readonly #git: GitRunner;
  readonly #deadline: number;
  readonly #askRemote: boolean;
  readonly #activeSlugs: ReadonlySet<string>;
  readonly #platform: NodeJS.Platform;

  constructor(git: GitRunner, deadline: number, askRemote: boolean, activeSlugs: readonly string[] = [], platform: NodeJS.Platform = process.platform) {
    this.#git = git;
    this.#deadline = deadline;
    this.#askRemote = askRemote;
    this.#activeSlugs = new Set(activeSlugs);
    this.#platform = platform;
  }

  remaining(): number {
    return this.#deadline - Date.now();
  }

  run(cwd: string, args: string[], timeoutMs = QUICK_TIMEOUT_MS, extra: { maxBytes?: number; stdin?: string } = {}): Promise<GitResult> {
    const budget = Math.min(timeoutMs, this.remaining());
    if (budget <= 0) return Promise.resolve({ ok: false, code: null, stdout: '', stderr: 'time budget exhausted', timedOut: true });
    return this.#git(cwd, args, { timeoutMs: budget, ...extra });
  }

  async count(cwd: string, args: string[]): Promise<number | null> {
    const result = await this.run(cwd, ['rev-list', '--count', ...args]);
    const value = Number(result.stdout.trim());
    return result.ok && Number.isFinite(value) ? value : null;
  }

  /**
   * Correct a branch's ahead/behind with the remote's tip as it is now. The numbers `git status`
   * gives are against the remote-tracking ref, which is only as fresh as this clone's last fetch.
   */
  private async againstRemote(path: string, state: WorktreeState, headOid: string, remote: RemoteTips): Promise<void> {
    if (state.detached || !state.upstream || !state.upstream.startsWith(`${remote.name}/`)) return;
    const tip = remote.heads.get(state.upstream.slice(remote.name.length + 1));
    if (!tip) {
      // The branch was deleted on the remote; what was pushed before is still known locally.
      state.upstream_gone = true;
      state.ahead = null;
      state.behind = null;
      return;
    }
    state.upstream_gone = false;
    if (tip === headOid) {
      state.remote_checked = true;
      state.ahead = 0;
      state.behind = 0;
      return;
    }
    const present = await this.run(path, ['cat-file', '-e', `${tip}^{commit}`]);
    if (present.timedOut) return;
    if (!present.ok) {
      // The remote moved on to commits this clone never fetched: behind by an unknown amount.
      state.remote_checked = true;
      state.remote_unfetched = true;
      state.behind = null;
      return;
    }
    const counts = await this.run(path, ['rev-list', '--left-right', '--count', `HEAD...${tip}`]);
    const match = /^(\d+)\s+(\d+)/.exec(counts.stdout.trim());
    if (!counts.ok || !match) return;
    state.remote_checked = true;
    state.ahead = Number(match[1]);
    state.behind = Number(match[2]);
  }

  async worktree(path: string, listed: ParsedWorktree | null, hasRemote: boolean, remote: RemoteTips | null): Promise<WorktreeState> {
    const state = emptyState(path);
    if (listed) {
      state.branch = listed.branch;
      state.detached = listed.detached;
      state.head = listed.head.slice(0, 12);
      if (listed.locked) state.locked = true;
      if (listed.prunable) state.prunable = true;
    }
    if (managedWorktreeSlug(path)) state.managed = true;
    if (state.prunable || (await pathKind(path)) !== 'dir') {
      state.prunable = true;
      return state;
    }
    const status = await this.run(path, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], STATUS_TIMEOUT_MS, { maxBytes: STATUS_MAX_BYTES });
    if (!status.ok && !status.truncated) {
      state.error = gitError(status, 'status');
      return state;
    }
    const parsed = parseStatusPorcelainV2(status.stdout);
    Object.assign(state, {
      branch: parsed.branch, detached: parsed.detached, head: parsed.oid.slice(0, 12), upstream: parsed.upstream,
      upstream_gone: parsed.upstream_gone, ahead: parsed.ahead, behind: parsed.behind,
      staged: parsed.staged, unstaged: parsed.unstaged, untracked: parsed.untracked, conflicted: parsed.conflicted,
      staged_files: parsed.staged_files, unstaged_files: parsed.unstaged_files, untracked_files: parsed.untracked_files,
    });
    if (status.truncated) state.error = 'status output was cut (very many changed files) — counts are a lower bound';
    state.operation = await operationInProgress(await gitDirOf(path));
    if (parsed.oid && parsed.oid !== '(initial)') {
      if (remote) await this.againstRemote(path, state, parsed.oid, remote);
      if (state.detached) state.unpushed_commits = await this.count(path, ['HEAD', '--not', '--branches', '--remotes', '--tags']);
      else if (hasRemote && (!state.upstream || state.upstream_gone)) state.unpushed_commits = await this.count(path, ['HEAD', '--not', '--remotes']);
    }
    return state;
  }

  async repository(plan: RepoPlan): Promise<RepoCheck | ProjectCheckSkipped> {
    const started = Date.now();
    const errors: string[] = [];
    const note = (message: string) => {
      if (errors.length < MAX_ERRORS) errors.push(message);
    };
    const listed = await this.run(plan.entry, ['worktree', 'list', '--porcelain']);
    const trees = listed.ok ? parseWorktreeList(listed.stdout).map((tree) => ({ ...tree, path: hostPath(tree.path, this.#platform) })) : [];
    if (!listed.ok) note(gitError(listed, 'worktree list'));
    const mainListed = trees[0] ?? null;
    if (mainListed?.bare) return { path: mainListed.path, project_id: plan.project_id, project: plan.project, reason: 'bare' };
    const mainPath = mainListed?.path || plan.entry;

    const busy = plan.sessions.filter((session) => session.busy).map(sessionRef);
    // A ticket run working in its worktree right now keeps the repository in use too.
    for (const tree of trees.slice(1)) {
      const slug = managedWorktreeSlug(tree.path);
      if (slug && this.#activeSlugs.has(slug)) busy.push({ cli: 'ticket', session_id: slug, title: 'AWB ticket run', cwd: tree.path, last_used_at: null });
    }
    const remotesOut = await this.run(mainPath, ['config', '--get-regexp', '^remote\\..*\\.url$']);
    const remotes = new Map<string, string>();
    for (const line of remotesOut.stdout.split(/\r?\n/)) {
      const match = /^remote\.(.+)\.url\s+(.*)$/.exec(line);
      if (match && !remotes.has(match[1])) remotes.set(match[1], match[2]);
    }

    // The remote the checked-out branch follows, else origin.
    const upstreamRemote = async (): Promise<string | null> => {
      const head = await this.run(mainPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const branch = head.ok ? head.stdout.trim() : '';
      if (!branch) return null;
      const remote = await this.run(mainPath, ['config', '--get', `branch.${branch}.remote`]);
      const name = remote.ok ? remote.stdout.trim() : '';
      return name && remotes.has(name) ? name : null;
    };
    const remoteName = remotes.size ? (await upstreamRemote()) ?? (remotes.has('origin') ? 'origin' : [...remotes.keys()][0]) : null;

    const remoteCheck: RepoCheck['remote_check'] = { attempted: false, last_fetch_at: null };
    try {
      remoteCheck.last_fetch_at = (await stat(join(plan.commonDir, 'FETCH_HEAD'))).mtime.toISOString();
    } catch {
      // never fetched
    }
    let tips: RemoteTips | null = null;
    if (!this.#askRemote) remoteCheck.reason = 'not_requested';
    else if (!remoteName) remoteCheck.reason = 'no_remote';
    else if (this.remaining() < 3_000) remoteCheck.reason = 'time_budget';
    else {
      remoteCheck.attempted = true;
      // Lists the remote's branch tips. Writes nothing here: no objects, no refs, no FETCH_HEAD.
      const result = await this.run(mainPath, ['-c', 'credential.interactive=false', 'ls-remote', '--heads', remoteName], REMOTE_TIMEOUT_MS, { maxBytes: 2 * 1024 * 1024 });
      remoteCheck.ok = result.ok;
      if (result.ok) tips = { name: remoteName, heads: parseRemoteHeads(result.stdout) };
      else remoteCheck.reason = remoteFailureReason(result);
    }

    const hasRemote = remotes.size > 0;
    const main = await this.worktree(mainPath, mainListed, hasRemote, tips);
    const linked = trees.slice(1);
    const worktrees: WorktreeState[] = [];
    for (const tree of linked.slice(0, MAX_WORKTREES)) worktrees.push(await this.worktree(tree.path, tree, hasRemote, tips));

    const stash = await this.run(mainPath, ['stash', 'list', '--format=%gs']);
    const stashLines = stash.ok ? stash.stdout.split(/\r?\n/).filter(Boolean) : [];
    if (!stash.ok) note(gitError(stash, 'stash list'));

    // Local branches that are checked out nowhere but still hold commits no remote has.
    const checkedOut = new Set([main.branch, ...worktrees.map((tree) => tree.branch), ...linked.map((tree) => tree.branch)].filter(Boolean) as string[]);
    const refs = await this.run(mainPath, ['for-each-ref', `--format=${BRANCH_REF_FORMAT}`, 'refs/heads']);
    if (!refs.ok) note(gitError(refs, 'branch list'));
    const local = parseBranchRefs(refs.stdout);
    await this.commitTimes([main, ...worktrees], local);
    const others = local
      .filter((branch) => !checkedOut.has(branch.name))
      .sort((a, b) => (b.committed_at ?? 0) - (a.committed_at ?? 0));
    const branches: BranchLeftover[] = [];
    let probes = 0;
    let unprobed = 0;
    for (const branch of others) {
      const tracked = tips && branch.upstream?.startsWith(`${tips.name}/`) ? branch.upstream.slice(tips.name.length + 1) : null;
      let unpushed = 0;
      // The remote holds exactly this commit under the tracked (or the same) name: nothing to push.
      if (tips && tips.heads.get(tracked ?? branch.name) === branch.head) unpushed = 0;
      else if (branch.upstream && !branch.upstream_gone) unpushed = branch.ahead;
      else if (!hasRemote) unpushed = 0;
      else if (probes >= MAX_BRANCH_PROBES || this.remaining() <= 0) {
        unprobed += 1;
        continue;
      } else {
        probes += 1;
        unpushed = (await this.count(mainPath, [`refs/heads/${branch.name}`, '--not', '--remotes'])) ?? 0;
      }
      if (unpushed > 0) {
        branches.push({
          name: redactText(branch.name).slice(0, 120),
          upstream: branch.upstream,
          upstream_gone: branch.upstream_gone,
          unpushed_commits: unpushed,
          last_commit_at: branch.committed_at ? new Date(branch.committed_at).toISOString() : null,
        });
      }
    }
    if (unprobed) note(`${unprobed} more local branch(es) without an upstream were not examined`);

    const lfs = await this.lfs(plan.commonDir, mainPath, main);
    const last = [...plan.sessions].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))[0];
    const repo: RepoCheck = {
      path: mainPath,
      sources: [...(plan.fromProject ? ['project' as const] : []), ...(plan.fromSession ? ['session' as const] : [])],
      ...(plan.project_id ? { project_id: plan.project_id } : {}),
      ...(plan.project ? { project: plan.project } : {}),
      remote: remoteName ? { name: remoteName, url: redactRemoteUrl(remotes.get(remoteName) || '') } : null,
      remote_count: remotes.size,
      remote_check: remoteCheck,
      main,
      worktrees,
      worktrees_omitted: Math.max(0, linked.length - MAX_WORKTREES),
      stash_count: stashLines.length,
      stashes: stashLines.slice(0, MAX_STASH_EXAMPLES).map((line) => redactText(line).slice(0, 120)),
      branches: branches.slice(0, MAX_BRANCHES),
      branches_omitted: Math.max(0, branches.length - MAX_BRANCHES),
      lfs,
      busy_sessions: busy,
      last_session: last ? sessionRef(last) : null,
      leftovers: [],
      errors,
      duration_ms: 0,
    };
    repo.leftovers = leftoversOf({ ...repo, branches });
    repo.duration_ms = Date.now() - started;
    return repo;
  }

  /** When each checked-out commit was made: a branch's date is already in the ref list, a detached HEAD is asked for. */
  private async commitTimes(trees: readonly WorktreeState[], branches: readonly ParsedBranch[]): Promise<void> {
    const dates = new Map(branches.map((branch) => [branch.name, branch.committed_at]));
    for (const tree of trees) {
      if (!tree.head || tree.prunable) continue;
      let at = tree.branch ? dates.get(tree.branch) ?? null : null;
      if (tree.detached) {
        const seconds = Number((await this.run(tree.path, ['log', '-1', '--format=%ct', 'HEAD'])).stdout.trim());
        at = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
      }
      tree.last_commit_at = at === null ? null : new Date(at).toISOString();
    }
  }

  /**
   * LFS files touched by the commits this clone has not pushed. A local
   * approximation (tree diff + attributes): it does not ask the LFS server
   * which objects it already holds.
   */
  private async lfs(commonDir: string, mainPath: string, main: WorktreeState): Promise<RepoCheck['lfs']> {
    const none = { tracked: false, unpushed_files: null, examples: [] };
    let tracked = (await pathKind(join(commonDir, 'lfs'))) === 'dir';
    if (!tracked) {
      try {
        const attributes = await readFile(join(mainPath, '.gitattributes'), 'utf8');
        tracked = /filter=lfs/.test(attributes.slice(0, 256 * 1024));
      } catch {
        tracked = false;
      }
    }
    if (!tracked) return none;
    if (!main.upstream || main.upstream_gone || !(main.ahead && main.ahead > 0)) return { tracked, unpushed_files: null, examples: [] };
    const diff = await this.run(mainPath, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AM', `${main.upstream}...HEAD`]);
    if (!diff.ok && !diff.truncated) return { tracked, unpushed_files: null, examples: [] };
    const paths = diff.stdout.split('\0').filter(Boolean).slice(0, 5_000);
    if (!paths.length) return { tracked, unpushed_files: 0, examples: [] };
    const attrs = await this.run(mainPath, ['check-attr', '-z', '--stdin', 'filter'], QUICK_TIMEOUT_MS, { stdin: `${paths.join('\0')}\0`, maxBytes: 2 * 1024 * 1024 });
    if (!attrs.ok) return { tracked, unpushed_files: null, examples: [] };
    // `-z` output: path NUL attribute NUL value NUL, repeated.
    const fields = attrs.stdout.split('\0');
    const files: string[] = [];
    for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === 'lfs') files.push(fields[i]);
    return { tracked, unpushed_files: files.length, examples: files.slice(0, MAX_FILE_EXAMPLES).map(clipPath) };
  }
}

/**
 * Check every project repository on this host. Never throws for a single bad
 * repository — what could not be read is reported inside the result.
 */
export async function runProjectCheck(options: ProjectCheckOptions = {}): Promise<ProjectCheckResult> {
  const started = Date.now();
  const now = options.now ?? started;
  const git = options.runGit ?? defaultRunGit;
  const sessionDays = Math.max(1, options.sessionDays ?? DEFAULT_SESSION_DAYS);
  const maxRepos = Math.max(1, options.maxRepos ?? DEFAULT_MAX_REPOS);
  const platform = options.platform ?? process.platform;
  const askRemote = options.remote !== false;
  const deadline = started + Math.max(1_000, options.deadlineMs ?? DEFAULT_DEADLINE_MS);

  const versionOut = await git(process.cwd(), ['version'], { timeoutMs: QUICK_TIMEOUT_MS });
  const gitVersion = versionOut.ok ? (versionOut.stdout.trim().replace(/^git version\s+/i, '') || 'unknown') : null;
  const folderKey = (path: string) => {
    const key = hostPath(path, platform).replace(/[\\/]+$/, '');
    return platform === 'win32' ? key.toLowerCase() : key;
  };

  const candidates = new Map<string, Candidate>();
  const folders = (options.folders ?? []).filter((folder) => folder && typeof folder.path === 'string' && folder.path.trim());
  for (const folder of folders) {
    const key = folderKey(folder.path.trim());
    if (!candidates.has(key)) {
      candidates.set(key, { folder: folder.path.trim(), project_id: folder.project_id, project: folder.project, fromProject: true, sessions: [] });
    }
  }
  const cutoff = now - sessionDays * 24 * 60 * 60_000;
  const recent = (options.sessions ?? [])
    .filter((session) => session && typeof session.cwd === 'string' && session.cwd.trim())
    .filter((session) => session.busy || !session.updated_at || Date.parse(session.updated_at) >= cutoff)
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  let sessionFolders = 0;
  for (const session of recent) {
    const key = folderKey(session.cwd.trim());
    let candidate = candidates.get(key);
    if (!candidate) {
      if (sessionFolders >= MAX_SESSION_FOLDERS) continue;
      sessionFolders += 1;
      candidate = { folder: session.cwd.trim(), fromProject: false, sessions: [] };
      candidates.set(key, candidate);
    }
    candidate.sessions.push(session);
  }

  const result: ProjectCheckResult = {
    version: PROJECT_CHECK_VERSION,
    checked_at: new Date(now).toISOString(),
    duration_ms: 0,
    git_version: gitVersion,
    remote_requested: askRemote,
    scope: { project_folders: folders.length, session_folders: sessionFolders, session_days: sessionDays },
    disks: await diskSpace(folders.map((folder) => folder.path.trim())),
    repositories: [],
    skipped: [],
    truncated: false,
  };
  if (!gitVersion) {
    result.duration_ms = Date.now() - started;
    return result;
  }
  const check = new Check(git, deadline, askRemote, options.activeWorktreeSlugs, platform);

  // Folder → repository (by its common git dir, so a worktree and a subfolder land on the same one).
  const plans = new Map<string, RepoPlan>();
  await pool([...candidates.values()], RESOLVE_CONCURRENCY, async (candidate) => {
    const skip = (reason: ProjectCheckSkipped['reason']) => {
      if (candidate.fromProject) result.skipped.push({ path: candidate.folder, project_id: candidate.project_id, project: candidate.project, reason });
    };
    if ((await pathKind(candidate.folder)) !== 'dir') return skip('missing');
    const resolved = await check.run(candidate.folder, ['rev-parse', '--git-common-dir']);
    const line = resolved.stdout.split(/\r?\n/)[0]?.trim();
    if (!resolved.ok || !line) return skip(resolved.timedOut ? 'time_budget' : 'not_git');
    // The real path, so every way in lands on one key: git answers relative or absolute depending on where
    // it was asked, and a folder may be reached through a symlink or a Windows 8.3 short name (RUNNER~1).
    const asked = isAbsolute(line) ? line : resolve(candidate.folder, line);
    const commonDir = hostPath(await realpath(asked).catch(() => asked), platform);
    const key = folderKey(commonDir);
    const used = Math.max(0, ...candidate.sessions.map((session) => Date.parse(session.updated_at || '') || 0));
    const plan = plans.get(key);
    if (!plan) {
      plans.set(key, {
        commonDir, entry: candidate.folder, project_id: candidate.project_id, project: candidate.project,
        fromProject: candidate.fromProject, fromSession: candidate.sessions.length > 0, sessions: [...candidate.sessions], lastUsed: used,
      });
      return undefined;
    }
    if (candidate.fromProject && !plan.fromProject) {
      plan.fromProject = true;
      plan.project_id = candidate.project_id;
      plan.project = candidate.project;
      plan.entry = candidate.folder;
    }
    if (candidate.sessions.length) plan.fromSession = true;
    plan.sessions.push(...candidate.sessions);
    plan.lastUsed = Math.max(plan.lastUsed, used);
    return undefined;
  });

  // Registered projects first, then the most recently used.
  const ordered = [...plans.values()].sort((a, b) => Number(b.fromProject) - Number(a.fromProject) || b.lastUsed - a.lastUsed || a.entry.localeCompare(b.entry));
  for (const plan of ordered.slice(maxRepos)) {
    result.skipped.push({ path: plan.entry, project_id: plan.project_id, project: plan.project, reason: 'repo_limit' });
    result.truncated = true;
  }
  const checked = await pool(ordered.slice(0, maxRepos), REPO_CONCURRENCY, async (plan) => {
    if (check.remaining() <= 0) {
      return { path: plan.entry, project_id: plan.project_id, project: plan.project, reason: 'time_budget' as const };
    }
    return check.repository(plan);
  });
  for (const entry of checked) {
    if ('reason' in entry) {
      result.skipped.push(entry);
      if (entry.reason === 'time_budget') result.truncated = true;
    } else {
      result.repositories.push(entry);
    }
  }
  result.skipped.sort((a, b) => a.path.localeCompare(b.path));
  result.duration_ms = Date.now() - started;
  return result;
}

// ─── Registered folders, remembered for the command line ─────────────────

const FOLDER_CACHE_PATH = join(AGENT_MANAGER_HOME, 'project-check-folders.json');

/**
 * Keep the project folders the server last sent, so `awb-agent-manager project-check` on the host
 * covers the same registered projects without asking the server. Lives in the manager's own home.
 */
export async function rememberProjectFolders(folders: readonly ProjectCheckFolderInput[], path = FOLDER_CACHE_PATH): Promise<void> {
  const clean = folders
    .filter((folder) => folder && typeof folder.path === 'string' && folder.path.trim())
    .map((folder) => ({ path: folder.path.trim(), ...(folder.project_id ? { project_id: String(folder.project_id) } : {}), ...(folder.project ? { project: String(folder.project) } : {}) }));
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify({ saved_at: new Date().toISOString(), folders: clean }, null, 2));
  await rename(temp, path);
}

export async function recalledProjectFolders(path = FOLDER_CACHE_PATH): Promise<{ saved_at: string | null; folders: ProjectCheckFolderInput[] }> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    const folders = Array.isArray(parsed?.folders) ? parsed.folders.filter((folder: any) => folder && typeof folder.path === 'string') : [];
    return { saved_at: typeof parsed?.saved_at === 'string' ? parsed.saved_at : null, folders };
  } catch {
    return { saved_at: null, folders: [] };
  }
}

// ─── Text for the command line ───────────────────────────────────────────

function stateLine(tree: WorktreeState): string {
  const parts: string[] = [];
  if (tree.error) parts.push(tree.error);
  if (tree.prunable) parts.push('folder is gone');
  if (tree.detached) parts.push(`detached HEAD at ${tree.head || '?'}`);
  if (tree.operation) parts.push(`${tree.operation} in progress`);
  const dirty = [
    tree.staged ? `${tree.staged} staged` : '',
    tree.unstaged ? `${tree.unstaged} modified` : '',
    tree.conflicted ? `${tree.conflicted} conflicted` : '',
    tree.untracked ? `${tree.untracked} untracked` : '',
  ].filter(Boolean);
  if (dirty.length) parts.push(dirty.join(', '));
  if (tree.upstream && !tree.upstream_gone) {
    if (tree.ahead) parts.push(`${tree.ahead} unpushed commit(s) vs ${tree.upstream}`);
    if (tree.behind) parts.push(`${tree.behind} behind ${tree.upstream}`);
    else if (tree.remote_unfetched) parts.push(`${tree.upstream} has new commits not fetched here`);
  } else if (tree.unpushed_commits) {
    parts.push(tree.detached
      ? `${tree.unpushed_commits} commit(s) on no branch`
      : `${tree.unpushed_commits} commit(s) on no remote (${tree.upstream_gone ? 'upstream is gone' : 'no upstream'})`);
  }
  return parts.join('; ') || 'clean';
}

/** Plain-text view for `awb-agent-manager project-check`. */
export function formatProjectCheck(result: ProjectCheckResult, options: { all?: boolean } = {}): string {
  const lines: string[] = [];
  if (!result.git_version) return 'git is not available on this host — nothing was checked.\n';
  const shown = result.repositories.filter((repo) => options.all || repo.leftovers.length > 0);
  lines.push(`Checked ${result.repositories.length} repositories in ${(result.duration_ms / 1000).toFixed(1)}s `
    + `(${result.scope.project_folders} project folder(s), ${result.scope.session_folders} session folder(s) from the last ${result.scope.session_days} days; `
    + `remotes ${result.remote_requested ? 'asked' : 'not asked'}; git ${result.git_version}).`);
  if (!shown.length) lines.push('Nothing is left unfinished.');
  for (const repo of shown) {
    const name = repo.project ? ` — ${repo.project}` : '';
    lines.push('');
    lines.push(`${repo.path}${name} [${repo.main.branch ?? 'detached'}]`);
    lines.push(`  ${stateLine(repo.main)}`);
    if (repo.remote_check.attempted && !repo.remote_check.ok) lines.push(`  remote not reached (${repo.remote_check.reason}) — ahead/behind is as of the last fetch${repo.remote_check.last_fetch_at ? ` (${repo.remote_check.last_fetch_at})` : ''}`);
    if (repo.stash_count) lines.push(`  ${repo.stash_count} stash(es)${repo.stashes.length ? `: ${repo.stashes.join(' | ')}` : ''}`);
    for (const tree of repo.worktrees) {
      if (options.all || worktreeHasLeftover(tree) || tree.prunable) lines.push(`  worktree ${tree.path} [${tree.branch ?? 'detached'}]: ${stateLine(tree)}`);
    }
    for (const branch of repo.branches) {
      lines.push(`  branch ${branch.name}: ${branch.unpushed_commits} unpushed commit(s)${branch.upstream ? '' : ' (no upstream)'}${branch.upstream_gone ? ' (upstream is gone)' : ''}`);
    }
    if (repo.branches_omitted) lines.push(`  … and ${repo.branches_omitted} more branch(es)`);
    if (repo.lfs.unpushed_files) lines.push(`  ${repo.lfs.unpushed_files} LFS file(s) in the unpushed commits`);
    if (repo.busy_sessions.length) lines.push(`  in use now by ${repo.busy_sessions.length} session(s)`);
    if (repo.last_session) lines.push(`  last session: ${repo.last_session.cli} ${repo.last_session.session_id}${repo.last_session.title ? ` "${repo.last_session.title}"` : ''}`);
    for (const error of repo.errors) lines.push(`  note: ${error}`);
  }
  if (result.skipped.length) {
    lines.push('');
    lines.push('Not checked:');
    for (const skipped of result.skipped) lines.push(`  ${skipped.path} (${skipped.reason})`);
  }
  return `${lines.join('\n')}\n`;
}
