// Project check (docs/project-check.md) — what is left unfinished in a host's
// project repositories. Parsing and rules are tested on fixed text; the check
// itself runs real `git` against throwaway repositories, and proves that it
// writes nothing into them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  BRANCH_REF_FORMAT,
  diskSpace,
  formatProjectCheck,
  hasUnfinishedWork,
  hostPath,
  isInsideFolder,
  leftoversOf,
  managedWorktreeSlug,
  parseBranchRefs,
  parseRemoteHeads,
  parseStatusPorcelainV2,
  parseWorktreeList,
  recalledProjectFolders,
  redactRemoteUrl,
  redactText,
  rememberProjectFolders,
  remoteFailureReason,
  runProjectCheck,
  worktreeHasLeftover,
} from '../dist/lib/project-check.js';

const MAIN_JS = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function commit(repo, file, text, message) {
  await fsp.writeFile(join(repo, file), text);
  git(repo, ['add', file]);
  git(repo, ['commit', '-q', '-m', message]);
}

/** A bare remote with one commit on main and a clone of it. */
async function makeClone(name = 'clone') {
  // The canonical path: git reports the real one (no Windows 8.3 short name like RUNNER~1, no macOS /var symlink).
  const root = realpathSync.native(await fsp.mkdtemp(join(tmpdir(), 'awb-project-check-')));
  const remote = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env: GIT_ENV });
  const seed = join(root, 'seed');
  await fsp.mkdir(seed);
  git(seed, ['init', '-q', '-b', 'main']);
  await commit(seed, 'README.md', 'one\n', 'first');
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', '-q', '-u', 'origin', 'main']);
  const clone = join(root, name);
  execFileSync('git', ['clone', '-q', remote, clone], { env: GIT_ENV });
  return { root, remote, seed, clone };
}

/** Every file under `.git` with its content hash — to prove a check wrote nothing. */
async function snapshot(dir) {
  const out = {};
  async function walk(current) {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) out[path] = createHash('sha1').update(await fsp.readFile(path)).digest('hex');
    }
  }
  await walk(dir);
  return out;
}

const only = (result, path) => {
  const repo = result.repositories.find((r) => r.path === path);
  assert.ok(repo, `repository ${path} is in the result (got ${result.repositories.map((r) => r.path).join(', ')})`);
  return repo;
};

// ─── Parsing ─────────────────────────────────────────────────────────────

test('status: branch header, staged, unstaged, renamed, conflicted and untracked entries', () => {
  const entries = [
    '# branch.oid 1111111111111111111111111111111111111111',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +3 -2',
    '1 M. N... 100644 100644 100644 aaaa bbbb staged only.txt',
    '1 .M N... 100644 100644 100644 aaaa aaaa src/modified file.ts',
    '1 MM N... 100644 100644 100644 aaaa bbbb both.ts',
    '2 R. N... 100644 100644 100644 aaaa aaaa R100 new name.ts', 'old name.ts',
    'u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.ts',
    '? notes.txt',
    '? scratch dir/',
    '! ignored.log',
  ];
  const parsed = parseStatusPorcelainV2(`${entries.join('\0')}\0`);
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.detached, false);
  assert.equal(parsed.upstream, 'origin/main');
  assert.equal(parsed.upstream_gone, false);
  assert.deepEqual([parsed.ahead, parsed.behind], [3, 2]);
  assert.equal(parsed.staged, 3, 'staged only + both + rename');
  assert.equal(parsed.unstaged, 2, 'modified + both');
  assert.equal(parsed.conflicted, 1);
  assert.equal(parsed.untracked, 2, 'ignored files are not counted');
  assert.deepEqual(parsed.staged_files, ['staged only.txt', 'both.ts', 'new name.ts'], 'a rename shows its new path, never the old one as an entry');
  assert.deepEqual(parsed.unstaged_files, ['src/modified file.ts', 'both.ts', 'conflict.ts']);
  assert.deepEqual(parsed.untracked_files, ['notes.txt', 'scratch dir/']);
});

test('status: detached HEAD, a gone upstream and an unborn branch', () => {
  const detached = parseStatusPorcelainV2('# branch.oid 2222222222222222222222222222222222222222\0# branch.head (detached)\0');
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, null);

  const gone = parseStatusPorcelainV2('# branch.oid 3333\0# branch.head feature\0# branch.upstream origin/feature\0');
  assert.equal(gone.upstream, 'origin/feature');
  assert.equal(gone.upstream_gone, true, 'an upstream without ahead/behind no longer exists');
  assert.equal(gone.ahead, null);

  const unborn = parseStatusPorcelainV2('# branch.oid (initial)\0# branch.head main\0? a.txt\0');
  assert.equal(unborn.oid, '(initial)');
  assert.equal(unborn.untracked, 1);
});

test('status: file examples are capped but counts are not', () => {
  const entries = ['# branch.oid 1\0# branch.head main'];
  for (let i = 0; i < 25; i += 1) entries.push(`? file-${i}.txt`);
  const parsed = parseStatusPorcelainV2(`${entries.join('\0')}\0`);
  assert.equal(parsed.untracked, 25);
  assert.equal(parsed.untracked_files.length, 4);
});

test('worktree list: main, branch, detached, locked and prunable entries', () => {
  const text = [
    'worktree /repo', 'HEAD aaaa', 'branch refs/heads/main', '',
    'worktree /repo/.awb/wt/1234abcd', 'HEAD bbbb', 'branch refs/heads/ticket/1234abcd-x', 'locked in use', '',
    'worktree /deploy', 'HEAD cccc', 'detached', '',
    'worktree /gone', 'HEAD dddd', 'branch refs/heads/old', 'prunable gitdir file points to non-existent location', '',
  ].join('\n');
  const trees = parseWorktreeList(text);
  assert.equal(trees.length, 4);
  assert.deepEqual(trees[0], { path: '/repo', head: 'aaaa', branch: 'main', detached: false, bare: false, locked: false, prunable: false });
  assert.equal(trees[1].branch, 'ticket/1234abcd-x');
  assert.equal(trees[1].locked, true);
  assert.equal(trees[2].detached, true);
  assert.equal(trees[3].prunable, true);
  assert.equal(parseWorktreeList('worktree /bare.git\nbare\n')[0].bare, true);
});

test('branch refs: upstream, ahead/behind and a gone upstream', () => {
  const line = (fields) => fields.join('\0');
  const parsed = parseBranchRefs([
    line(['main', 'a'.repeat(40), 'origin/main', 'ahead 2, behind 5', '1765500000']),
    line(['local-only', 'b'.repeat(40), '', '', '1765400000']),
    line(['merged', 'c'.repeat(40), 'origin/merged', 'gone', '1765300000']),
    line(['in-sync', 'd'.repeat(40), 'origin/in-sync', '', '']),
  ].join('\n'));
  assert.equal(parsed.length, 4);
  assert.deepEqual([parsed[0].ahead, parsed[0].behind, parsed[0].upstream], [2, 5, 'origin/main']);
  assert.equal(parsed[1].upstream, null);
  assert.equal(parsed[2].upstream_gone, true);
  assert.equal(parsed[3].committed_at, null);
  assert.ok(BRANCH_REF_FORMAT.includes('%(upstream:track,nobracket)'));
});

test('remote heads: branch name to commit id', () => {
  const heads = parseRemoteHeads(`${'a'.repeat(40)}\trefs/heads/main\n${'b'.repeat(40)}\trefs/heads/feat/x\nnot a ref line\n`);
  assert.equal(heads.get('main'), 'a'.repeat(40));
  assert.equal(heads.get('feat/x'), 'b'.repeat(40));
  assert.equal(heads.size, 2);
});

// ─── Secrets ─────────────────────────────────────────────────────────────

test('remote URLs never carry their credentials into a result', () => {
  assert.equal(redactRemoteUrl('https://parn:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/repo.git'), 'https://***@github.com/acme/repo.git');
  assert.equal(redactRemoteUrl('https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/repo.git'), 'https://***@github.com/acme/repo.git');
  assert.equal(redactRemoteUrl('https://oauth2:glpat-ABCDEFGHIJKLMNOPQRST@gitlab.example.com/a/b.git'), 'https://***@gitlab.example.com/a/b.git');
  assert.equal(redactRemoteUrl('https://github.com/acme/repo.git?access_token=secret123#frag'), 'https://github.com/acme/repo.git', 'query and fragment are dropped');
  assert.equal(redactRemoteUrl('https://github.com/acme/repo.git'), 'https://github.com/acme/repo.git');
  // An ssh login name is not a secret.
  assert.equal(redactRemoteUrl('git@github.com:acme/repo.git'), 'git@github.com:acme/repo.git');
  assert.equal(redactRemoteUrl('ssh://git@github.com/acme/repo.git'), 'ssh://git@github.com/acme/repo.git');
  // …but a password in an ssh URL is.
  assert.equal(redactRemoteUrl('ssh://deploy:hunter2@host.example/repo.git'), 'ssh://***@host.example/repo.git');
  assert.equal(redactRemoteUrl('/srv/git/repo.git'), '/srv/git/repo.git');
});

test('tokens in free text are masked', () => {
  const text = redactText('fatal: unable to access \'https://x-access-token:ghs_0123456789abcdefghijABCDEFGHIJ@github.com/a/b.git/\': 403; Authorization: Bearer abc.def.ghi github_pat_11AAAAAAA0abcdefghij_klmnop sk-ant-api03-abcdefghijklmnop');
  for (const secret of ['ghs_0123456789abcdefghijABCDEFGHIJ', 'abc.def.ghi', '11AAAAAAA0abcdefghij_klmnop', 'api03-abcdefghijklmnop']) {
    assert.ok(!text.includes(secret), `${secret} is masked in: ${text}`);
  }
  assert.ok(text.includes('https://***@github.com/a/b.git/'));
  assert.equal(redactText('WIP on main: fix the token refresh'), 'WIP on main: fix the token refresh', 'ordinary words stay');
});

test('a failed remote query is reported by class', () => {
  const failed = (stderr, timedOut = false) => ({ ok: false, code: 128, stdout: '', stderr, timedOut });
  assert.equal(remoteFailureReason(failed('', true)), 'timeout');
  assert.equal(remoteFailureReason(failed('fatal: could not read Username for \'https://github.com\': terminal prompts disabled')), 'auth');
  assert.equal(remoteFailureReason(failed('git@github.com: Permission denied (publickey).')), 'auth');
  assert.equal(remoteFailureReason(failed('fatal: unable to access \'https://x/\': Could not resolve host: x')), 'network');
  assert.equal(remoteFailureReason(failed('ERROR: Repository not found.')), 'remote_missing');
});

// ─── Rules ───────────────────────────────────────────────────────────────

test('folder containment handles subfolders, separators and Windows case', () => {
  assert.equal(isInsideFolder('/repo/apps/server', '/repo', 'linux'), true);
  assert.equal(isInsideFolder('/repo', '/repo/', 'linux'), true);
  assert.equal(isInsideFolder('/repository', '/repo', 'linux'), false, 'a name prefix is not a parent');
  assert.equal(isInsideFolder('/Repo/x', '/repo', 'linux'), false);
  assert.equal(isInsideFolder('D:\\Repository\\AWB\\apps', 'd:/repository/awb', 'win32'), true);
  assert.equal(isInsideFolder('E:\\Repository\\three-kingdoms-command', 'E:\\Repository\\three', 'win32'), false);
  assert.equal(isInsideFolder('/x', '', 'linux'), false);
});

test('git paths come back in the host\'s own form', () => {
  // Git prints `/` on Windows; registered folders and session cwds there use `\`.
  assert.equal(hostPath('C:/Users/runneradmin/AppData/Local/Temp/x/clone', 'win32'), 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\x\\clone');
  assert.equal(hostPath('D:/Repository/game/.git', 'win32'), 'D:\\Repository\\game\\.git');
  assert.equal(isInsideFolder(hostPath('D:/Repository/game', 'win32'), 'D:\\Repository\\game', 'win32'), true);
  assert.equal(hostPath('/mnt/data/repo', 'linux'), '/mnt/data/repo');
  assert.equal(hostPath('', 'win32'), '');
});

test('ticket worktrees are recognised by their path', () => {
  assert.equal(managedWorktreeSlug('/clone/.awb/wt/1234abcd'), '1234abcd');
  assert.equal(managedWorktreeSlug('D:\\Repo\\x\\.awb\\wt\\1234abcd\\'), '1234abcd');
  assert.equal(managedWorktreeSlug('/clone/.awb/wt/1234abcd/apps'), null);
  assert.equal(managedWorktreeSlug('/mnt/data/awb-deploy'), null);
});

const tree = (overrides = {}) => ({
  path: '/repo', branch: 'main', detached: false, head: 'abc', upstream: 'origin/main', upstream_gone: false,
  ahead: 0, behind: 0, unpushed_commits: null, staged: 0, unstaged: 0, untracked: 0, conflicted: 0,
  staged_files: [], unstaged_files: [], untracked_files: [], operation: null, ...overrides,
});
const repoOf = (overrides = {}) => ({ main: tree(), worktrees: [], stash_count: 0, branches: [], ...overrides });

test('leftovers: each kind of unfinished state has its code', () => {
  assert.deepEqual(leftoversOf(repoOf()), []);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ staged: 1 }) })), ['uncommitted']);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ conflicted: 2 }) })), ['uncommitted']);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ untracked: 3 }) })), ['untracked']);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ ahead: 2 }) })), ['unpushed']);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ upstream: null, ahead: null, behind: null, unpushed_commits: 4 }) })), ['unpushed']);
  assert.deepEqual(leftoversOf(repoOf({ stash_count: 1 })), ['stash']);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ detached: true, branch: null }) })), ['detached']);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ operation: 'rebase' }) })), ['operation']);
  assert.deepEqual(leftoversOf(repoOf({ branches: [{ name: 'x', upstream: null, upstream_gone: false, unpushed_commits: 1, last_commit_at: null }] })), ['branch']);
  assert.deepEqual(leftoversOf(repoOf({ main: tree({ error: 'status timed out' }) })), ['unreadable']);
  assert.deepEqual(leftoversOf(repoOf({ worktrees: [tree({ path: '/wt', unstaged: 1 })] })), ['worktree']);
  assert.deepEqual(leftoversOf(repoOf({ worktrees: [tree({ path: '/wt', operation: 'merge' })] })), ['worktree', 'operation']);
});

test('leftovers: a clone that is only behind is not unfinished work', () => {
  const behind = leftoversOf(repoOf({ main: tree({ behind: 12 }) }));
  assert.deepEqual(behind, ['behind']);
  assert.equal(hasUnfinishedWork(behind), false);
  const unfetched = leftoversOf(repoOf({ main: tree({ behind: null, remote_unfetched: true }) }));
  assert.deepEqual(unfetched, ['behind']);
  assert.equal(hasUnfinishedWork(unfetched), false);
  assert.equal(hasUnfinishedWork(['behind', 'stash']), true);
  assert.equal(hasUnfinishedWork([]), false);
});

test('a linked worktree counts only when it holds work that exists nowhere else', () => {
  assert.equal(worktreeHasLeftover(tree({ detached: true, branch: null, unpushed_commits: 0 })), false, 'a clean detached worktree (a deploy checkout) is fine');
  assert.equal(worktreeHasLeftover(tree({ untracked: 1 })), true);
  assert.equal(worktreeHasLeftover(tree({ ahead: 1 })), true);
  assert.equal(worktreeHasLeftover(tree({ detached: true, unpushed_commits: 2 })), true);
  assert.equal(worktreeHasLeftover(tree({ prunable: true, unstaged: 3 })), false, 'a record of a deleted folder holds nothing');
});

// ─── The check, on real repositories ─────────────────────────────────────

test('a clean, pushed clone has nothing left', async () => {
  const { clone } = await makeClone();
  const result = await runProjectCheck({ folders: [{ path: clone, project_id: 'p1', project: 'Demo' }], remote: false });
  const repo = only(result, clone);
  assert.deepEqual(repo.leftovers, []);
  assert.equal(repo.project, 'Demo');
  assert.deepEqual(repo.sources, ['project']);
  assert.deepEqual([repo.main.branch, repo.main.upstream, repo.main.ahead, repo.main.behind], ['main', 'origin/main', 0, 0]);
  assert.equal(repo.remote_check.attempted, false);
  assert.equal(repo.remote_check.reason, 'not_requested');
  assert.equal(result.truncated, false);
  assert.equal(formatProjectCheck(result).includes('Nothing is left unfinished.'), true);
});

test('uncommitted, untracked, unpushed, stash, branch, worktree and a half-done merge are all found', async () => {
  const { clone, root } = await makeClone();
  // An unpushed commit, a local branch nobody pushed, and a stash.
  await commit(clone, 'a.txt', 'a\n', 'unpushed one');
  git(clone, ['branch', 'side']);
  git(clone, ['checkout', '-q', '-b', 'local-only']);
  await commit(clone, 'b.txt', 'b\n', 'local only');
  git(clone, ['checkout', '-q', 'main']);
  await fsp.writeFile(join(clone, 'README.md'), 'stashed\n');
  git(clone, ['stash', 'push', '-q', '-m', 'parked work']);
  // Staged, modified and untracked files in the main worktree.
  await fsp.writeFile(join(clone, 'staged.txt'), 's\n');
  git(clone, ['add', 'staged.txt']);
  await fsp.writeFile(join(clone, 'README.md'), 'edited\n');
  await fsp.writeFile(join(clone, 'untracked.txt'), 'u\n');
  // A linked worktree with its own uncommitted file, and a clean detached one.
  const dirty = join(root, 'wt-dirty');
  git(clone, ['worktree', 'add', '-q', '-b', 'wt-branch', dirty]);
  await fsp.writeFile(join(dirty, 'wip.txt'), 'w\n');
  const deploy = join(root, 'wt-deploy');
  git(clone, ['worktree', 'add', '-q', '--detach', deploy, 'origin/main']);

  const result = await runProjectCheck({ folders: [{ path: clone }], remote: false });
  const repo = only(result, clone);
  assert.deepEqual(repo.leftovers, ['uncommitted', 'untracked', 'unpushed', 'stash', 'worktree', 'branch']);
  assert.equal(hasUnfinishedWork(repo.leftovers), true);
  assert.deepEqual([repo.main.staged, repo.main.unstaged, repo.main.untracked], [1, 1, 1]);
  assert.deepEqual(repo.main.staged_files, ['staged.txt']);
  assert.deepEqual(repo.main.unstaged_files, ['README.md']);
  assert.deepEqual(repo.main.untracked_files, ['untracked.txt']);
  assert.equal(repo.main.ahead, 1);
  assert.equal(repo.stash_count, 1);
  assert.match(repo.stashes[0], /parked work/);
  assert.deepEqual(repo.branches.map((b) => [b.name, b.unpushed_commits]).sort(), [['local-only', 2], ['side', 1]], 'branches checked out nowhere, with commits no remote has');
  assert.equal(repo.worktrees.length, 2);
  const [wtDirty, wtDeploy] = [repo.worktrees.find((t) => t.path === dirty), repo.worktrees.find((t) => t.path === deploy)];
  assert.equal(wtDirty.untracked, 1);
  assert.equal(wtDirty.branch, 'wt-branch');
  assert.equal(wtDirty.unpushed_commits, 1, 'its branch has no upstream and holds the unpushed commit');
  assert.equal(worktreeHasLeftover(wtDirty), true);
  assert.equal(wtDeploy.detached, true);
  assert.equal(wtDeploy.unpushed_commits, 0);
  assert.equal(worktreeHasLeftover(wtDeploy), false);

  // A merge left open with a conflict.
  git(clone, ['stash', 'drop', '-q']);
  git(clone, ['checkout', '-q', '--', 'README.md']);
  await commit(clone, 'README.md', 'main side\n', 'main edit');
  git(clone, ['checkout', '-q', 'side']);
  await commit(clone, 'README.md', 'other side\n', 'side edit');
  git(clone, ['checkout', '-q', 'main']);
  spawnSync('git', ['-C', clone, 'merge', 'side'], { env: GIT_ENV });
  const merging = only(await runProjectCheck({ folders: [{ path: clone }], remote: false }), clone);
  assert.equal(merging.main.operation, 'merge');
  assert.equal(merging.main.conflicted, 1);
  assert.ok(merging.leftovers.includes('operation'));
  const text = formatProjectCheck({ ...result, repositories: [merging] });
  assert.match(text, /merge in progress/);
});

test('a detached HEAD in the main worktree is reported, with commits that are on no branch', async () => {
  const { clone } = await makeClone();
  git(clone, ['checkout', '-q', '--detach']);
  await commit(clone, 'orphan.txt', 'o\n', 'on no branch');
  const repo = only(await runProjectCheck({ folders: [{ path: clone }], remote: false }), clone);
  assert.equal(repo.main.detached, true);
  assert.equal(repo.main.branch, null);
  assert.equal(repo.main.unpushed_commits, 1);
  assert.ok(repo.leftovers.includes('detached'));
  assert.ok(repo.leftovers.includes('unpushed'));
});

test('each checked-out commit says when it was made: pushed or not, on a branch or detached, in a worktree', async () => {
  const { root, clone } = await makeClone();
  const at = (date) => ({ ...GIT_ENV, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: date });
  const commitAt = (cwd, date) => execFileSync('git', ['-C', cwd, 'commit', '-q', '--allow-empty', '-m', date], { env: at(date) });
  const side = join(root, 'side');
  git(clone, ['worktree', 'add', '-q', '-b', 'side', side]);
  commitAt(side, '2026-05-02T03:04:05Z');
  commitAt(clone, '2026-05-01T00:00:00Z');
  const repo = only(await runProjectCheck({ folders: [{ path: clone }], remote: false }), clone);
  assert.equal(repo.main.last_commit_at, '2026-05-01T00:00:00.000Z', 'the committer date of a commit that was never pushed');
  assert.equal(repo.worktrees.find((tree) => tree.path === side).last_commit_at, '2026-05-02T03:04:05.000Z');

  git(clone, ['checkout', '-q', '--detach', 'side']);
  assert.equal(only(await runProjectCheck({ folders: [{ path: clone }], remote: false }), clone).main.last_commit_at, '2026-05-02T03:04:05.000Z', 'a detached commit');

  const empty = join(root, 'empty');
  await fsp.mkdir(empty);
  git(empty, ['init', '-q', '-b', 'main']);
  assert.equal(only(await runProjectCheck({ folders: [{ path: empty }], remote: false }), empty).main.last_commit_at ?? null, null, 'no commit yet');
});

test('the remote is asked for its tips: a stale clone is found without fetching, and nothing is written', async () => {
  const { clone, seed } = await makeClone();
  await commit(seed, 'new.txt', 'n\n', 'pushed from elsewhere');
  git(seed, ['push', '-q', 'origin', 'main']);
  const trackingBefore = git(clone, ['rev-parse', 'origin/main']);
  const before = await snapshot(join(clone, '.git'));

  const result = await runProjectCheck({ folders: [{ path: clone }] });
  const repo = only(result, clone);
  assert.equal(repo.remote_check.attempted, true);
  assert.equal(repo.remote_check.ok, true);
  assert.equal(repo.main.remote_checked, true);
  assert.equal(repo.main.remote_unfetched, true, 'the remote holds a commit this clone never fetched');
  assert.equal(repo.main.behind, null);
  assert.deepEqual(repo.leftovers, ['behind']);
  assert.equal(hasUnfinishedWork(repo.leftovers), false);

  assert.equal(git(clone, ['rev-parse', 'origin/main']), trackingBefore, 'the remote-tracking ref did not move');
  assert.deepEqual(await snapshot(join(clone, '.git')), before, 'not one file under .git was added, removed or changed');
});

test('the remote tip corrects a stale tracking ref when the commits are already here', async () => {
  const { clone } = await makeClone();
  await commit(clone, 'a.txt', 'a\n', 'local work');
  git(clone, ['push', '-q', 'origin', 'main']);
  // As if the push went out some other way (another clone, a push to the bare URL): origin/main here still
  // points at the old tip. Set it back by hand — newer git moves it even on a push to the URL.
  git(clone, ['update-ref', 'refs/remotes/origin/main', 'HEAD~1']);
  assert.match(git(clone, ['status', '-sb']), /ahead 1/, 'git status alone still calls it unpushed');
  const repo = only(await runProjectCheck({ folders: [{ path: clone }] }), clone);
  assert.equal(repo.main.remote_checked, true);
  assert.deepEqual([repo.main.ahead, repo.main.behind], [0, 0]);
  assert.deepEqual(repo.leftovers, []);
});

test('a branch deleted on the remote keeps what was never pushed', async () => {
  const { clone, seed } = await makeClone();
  git(clone, ['checkout', '-q', '-b', 'feature']);
  await commit(clone, 'f.txt', 'f\n', 'feature one');
  git(clone, ['push', '-q', '-u', 'origin', 'feature']);
  await commit(clone, 'g.txt', 'g\n', 'feature two, unpushed');
  git(seed, ['push', '-q', 'origin', '--delete', 'feature']);
  const repo = only(await runProjectCheck({ folders: [{ path: clone }] }), clone);
  assert.equal(repo.main.upstream_gone, true);
  assert.equal(repo.main.unpushed_commits, 1, 'only the commit no remote ever had');
  assert.ok(repo.leftovers.includes('unpushed'));
});

test('a status check leaves the index untouched', async () => {
  const { clone } = await makeClone();
  // Touch a tracked file without changing it: a plain `git status` would refresh and rewrite the index.
  const future = new Date(Date.now() + 5_000);
  await fsp.utimes(join(clone, 'README.md'), future, future);
  const index = join(clone, '.git', 'index');
  const before = [(await fsp.stat(index)).mtimeMs, createHash('sha1').update(await fsp.readFile(index)).digest('hex')];
  await runProjectCheck({ folders: [{ path: clone }], remote: false });
  const after = [(await fsp.stat(index)).mtimeMs, createHash('sha1').update(await fsp.readFile(index)).digest('hex')];
  assert.deepEqual(after, before);
});

test('an embedded credential never reaches the result', async () => {
  const { clone } = await makeClone();
  const token = 'ghp_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
  git(clone, ['remote', 'set-url', 'origin', `https://deploy:${token}@example.invalid/acme/repo.git`]);
  await fsp.writeFile(join(clone, 'README.md'), 'edited\n');
  git(clone, ['stash', 'push', '-q', '-m', `wip with ${token} in the message`]);
  const result = await runProjectCheck({ folders: [{ path: clone }] });
  const repo = only(result, clone);
  assert.equal(repo.remote.url, 'https://***@example.invalid/acme/repo.git');
  assert.equal(repo.remote_check.attempted, true);
  assert.equal(repo.remote_check.ok, false, 'example.invalid cannot be reached');
  const serialized = JSON.stringify(result) + formatProjectCheck(result, { all: true });
  assert.ok(!serialized.includes(token), 'the token appears nowhere in the result or its text');
  assert.ok(!serialized.includes('deploy:'), 'nor does the login it came with');
});

test('scope: a repository reached by another path (a symlink, a short name) is still one repository', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows; the 8.3 short-name case runs there through the temp folder' }, async () => {
  const { clone, root } = await makeClone();
  await fsp.mkdir(join(clone, 'apps', 'server'), { recursive: true });
  const link = join(root, 'link');
  await fsp.symlink(clone, link, 'dir');
  const wt = join(root, 'wt');
  git(clone, ['worktree', 'add', '-q', '-b', 'wt', wt]);
  const result = await runProjectCheck({
    remote: false,
    folders: [{ path: link, project: 'Linked' }],
    sessions: [
      { cli: 'claude', session_id: 's-link', cwd: join(link, 'apps', 'server'), updated_at: new Date().toISOString() },
      { cli: 'codex', session_id: 's-wt', cwd: wt, updated_at: new Date().toISOString() },
    ],
  });
  assert.deepEqual(result.repositories.map((r) => r.path), [clone], 'the symlinked folder, its subfolder and the worktree are one repository');
  assert.equal(result.repositories[0].project, 'Linked');
});

test('scope: session folders resolve to their repository, old sessions and non-repositories are left out', async () => {
  const { clone, root } = await makeClone();
  const other = (await makeClone('other')).clone;
  await fsp.mkdir(join(clone, 'apps', 'server'), { recursive: true });
  const plain = join(root, 'not-a-repo');
  await fsp.mkdir(plain);
  const wt = join(root, 'wt');
  git(clone, ['worktree', 'add', '-q', '-b', 'wt', wt]);
  const now = Date.parse('2026-12-12T00:00:00Z');
  const result = await runProjectCheck({
    remote: false,
    now,
    folders: [{ path: join(root, 'missing'), project: 'Gone' }, { path: plain, project: 'Plain' }],
    sessions: [
      { cli: 'claude', session_id: 's-sub', cwd: join(clone, 'apps', 'server'), title: 'in a subfolder', updated_at: '2026-12-10T00:00:00Z' },
      { cli: 'codex', session_id: 's-wt', cwd: wt, title: 'in a worktree', updated_at: '2026-12-11T00:00:00Z' },
      { cli: 'claude', session_id: 's-old', cwd: other, title: 'long ago', updated_at: '2026-09-01T00:00:00Z' },
      { cli: 'claude', session_id: 's-plain', cwd: plain, title: 'no repo', updated_at: '2026-12-11T00:00:00Z' },
    ],
  });
  assert.deepEqual(result.repositories.map((r) => r.path), [clone], 'the subfolder and the worktree are one repository; the 3-month-old session adds none');
  const repo = result.repositories[0];
  assert.deepEqual(repo.sources, ['session']);
  assert.equal(repo.last_session.session_id, 's-wt', 'the most recently used session');
  assert.equal(repo.last_session.cli, 'codex');
  assert.deepEqual(result.skipped.map((s) => [s.project, s.reason]).sort(), [['Gone', 'missing'], ['Plain', 'not_git']], 'registered folders that cannot be checked are named; session folders are dropped silently');
  assert.equal(result.scope.session_days, 30);
});

test('in use: a session mid-turn and a running ticket worktree mark their repository', async () => {
  const { clone } = await makeClone();
  const ticket = join(clone, '.awb', 'wt', '1234abcd');
  git(clone, ['worktree', 'add', '-q', '-b', 'ticket/1234abcd', ticket]);
  const idle = await runProjectCheck({
    remote: false, folders: [{ path: clone }],
    sessions: [{ cli: 'claude', session_id: 'idle', cwd: clone, title: 'done', updated_at: new Date().toISOString(), busy: false }],
  });
  assert.deepEqual(only(idle, clone).busy_sessions, []);
  assert.equal(only(idle, clone).worktrees[0].managed, true);

  const busy = await runProjectCheck({
    remote: false, folders: [{ path: clone }],
    // An old record still counts while its process is mid-turn.
    sessions: [{ cli: 'claude', session_id: 'working', cwd: join(clone, '.awb'), title: 'at work', updated_at: '2020-01-01T00:00:00Z', busy: true }],
    activeWorktreeSlugs: ['1234abcd', 'ffffffff'],
  });
  assert.deepEqual(only(busy, clone).busy_sessions.map((s) => [s.cli, s.session_id]), [['claude', 'working'], ['ticket', '1234abcd']]);
});

test('bounds: the repository cap and the time budget leave the rest out and say so', async () => {
  const a = (await makeClone('a')).clone;
  const b = (await makeClone('b')).clone;
  const capped = await runProjectCheck({ remote: false, folders: [{ path: a, project: 'A' }, { path: b, project: 'B' }], maxRepos: 1 });
  assert.equal(capped.repositories.length, 1);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.skipped.map((s) => s.reason), ['repo_limit']);

  // A git that never answers in time: the run still ends, and reports what it could not read.
  let calls = 0;
  const slow = (cwd, args, options = {}) => new Promise((resolve) => {
    calls += 1;
    if (args[0] === 'version') return resolve({ ok: true, code: 0, stdout: 'git version 2.43.0\n', stderr: '', timedOut: false });
    setTimeout(() => resolve({ ok: false, code: null, stdout: '', stderr: '', timedOut: true }), Math.min(options.timeoutMs ?? 50, 400));
    return undefined;
  });
  const started = Date.now();
  const result = await runProjectCheck({ remote: false, folders: [{ path: a, project: 'A' }, { path: b, project: 'B' }], deadlineMs: 1_000, runGit: slow });
  assert.ok(Date.now() - started < 5_000, 'bounded by the deadline');
  assert.ok(calls > 1);
  assert.equal(result.repositories.length, 0);
  assert.deepEqual(result.skipped.map((s) => s.reason), ['time_budget', 'time_budget']);
});

test('free disk space: one entry per disk with the project folders on it, a missing folder is left out', async () => {
  const { root, clone } = await makeClone();
  const missing = join(root, 'not-here');
  const disks = await diskSpace([clone, root, missing], root);
  assert.equal(disks.length, 1, 'both folders and the home folder are on the same disk');
  const [disk] = disks;
  assert.deepEqual([disk.home, disk.folders], [true, [clone, root]]);
  assert.ok(disk.free_bytes > 0 && disk.free_bytes <= disk.total_bytes, JSON.stringify(disk));
  assert.deepEqual((await diskSpace([clone], missing)).map((item) => [item.home, item.folders]), [[false, [clone]]], 'without a home folder');

  const result = await runProjectCheck({ folders: [{ path: clone }], remote: false });
  assert.ok(result.disks.some((item) => item.folders.includes(clone)));
  assert.ok(result.disks.some((item) => item.home), 'the disk of the home folder is always there');
});

test('no git on the host is a result, not a crash', async () => {
  const result = await runProjectCheck({
    folders: [{ path: '/x' }],
    runGit: async () => ({ ok: false, code: null, stdout: '', stderr: 'spawn git ENOENT', timedOut: false }),
  });
  assert.equal(result.git_version, null);
  assert.deepEqual(result.repositories, []);
  assert.match(formatProjectCheck(result), /git is not available/);
});

// ─── Command line ────────────────────────────────────────────────────────

test('registered folders are remembered for the command line', async () => {
  const home = await fsp.mkdtemp(join(tmpdir(), 'awb-project-check-home-'));
  const path = join(home, 'nested', 'folders.json');
  assert.deepEqual(await recalledProjectFolders(path), { saved_at: null, folders: [] });
  await rememberProjectFolders([{ path: ' /repo/a ', project_id: 'p1', project: 'A' }, { path: '' }, { path: '/repo/b' }], path);
  const recalled = await recalledProjectFolders(path);
  assert.deepEqual(recalled.folders, [{ path: '/repo/a', project_id: 'p1', project: 'A' }, { path: '/repo/b' }]);
  assert.ok(recalled.saved_at);
});

test('awb-agent-manager project-check prints the result and exits without starting the manager', async () => {
  const { clone } = await makeClone();
  await fsp.writeFile(join(clone, 'untracked.txt'), 'u\n');
  const home = await fsp.mkdtemp(join(tmpdir(), 'awb-project-check-home-'));
  const env = { ...GIT_ENV, AWB_AGENT_MANAGER_HOME: home, HOME: home, USERPROFILE: home };
  const run = (args) => spawnSync(process.execPath, [MAIN_JS, 'project-check', ...args], { env, encoding: 'utf8', timeout: 60_000 });

  const json = run(['--json', '--offline', '--no-sessions', '--folder', clone]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.repositories.length, 1);
  assert.deepEqual(parsed.repositories[0].leftovers, ['untracked']);
  assert.equal(parsed.remote_requested, false);

  const text = run(['--offline', '--no-sessions', '--folder', clone]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /1 untracked/);
  assert.equal((await fsp.readdir(home)).filter((name) => /lock|pid/i.test(name)).length, 0, 'no lockfile: the manager did not start');

  const bad = run(['--nope']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Usage: awb-agent-manager project-check/);
});
