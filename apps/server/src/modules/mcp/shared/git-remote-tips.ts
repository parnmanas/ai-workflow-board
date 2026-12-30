/**
 * When was the last commit pushed to a repository, on any branch? (docs/auto-runs.md)
 *
 * The cache clone (`git-repo-cache.ts`) would answer this too, but it downloads
 * every commit and tree of the repository first — minutes and gigabytes for a
 * game project, only to read one date. Here the branch tips are listed with
 * `git ls-remote` (no clone), and only when they changed since the last look
 * one commit object per branch is fetched into a temporary folder (depth 1, no
 * trees, no files) that is deleted again.
 */

import { createHash } from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { listRepoBranches } from './git-branches';
import { applyCredential, runGit, type GitCredential } from './git-repo-cache';

const LIST_TIMEOUT_MS = 20_000;
const FETCH_TIMEOUT_MS = 90_000;
const READ_TIMEOUT_MS = 15_000;

export interface RemoteTipsInput {
  url: string;
  credential: GitCredential;
}

export interface RemoteCommit {
  sha: string;
  branch: string;
  /** Committer date. */
  at: Date;
}

/** A fingerprint of all branch tips — the same value means nothing was pushed. '' = the repository has no branch yet. */
export async function remoteTipsDigest(input: RemoteTipsInput): Promise<string> {
  const branches = await listRepoBranches({ url: input.url, credential: input.credential, timeoutMs: LIST_TIMEOUT_MS });
  if (!branches.length) return '';
  const lines = branches.map((branch) => `${branch.sha} ${branch.name}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** The newest commit among all branch tips, or null for a repository without commits. Error messages carry no credential. */
export async function newestRemoteCommit(input: RemoteTipsInput): Promise<RemoteCommit | null> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'awb-tips-'));
  try {
    await runGit(['init', '--quiet', '--bare', dir], { timeoutMs: READ_TIMEOUT_MS });
    await runGit([
      '-c', 'protocol.version=2', 'fetch', '--quiet', '--depth=1', '--filter=tree:0', '--no-tags', '--no-write-fetch-head',
      '--', applyCredential(input.url.trim(), input.credential), '+refs/heads/*:refs/heads/*',
    ], { cwd: dir, timeoutMs: FETCH_TIMEOUT_MS });
    const { stdout } = await runGit([
      'for-each-ref', '--sort=-committerdate', '--count=1', '--format=%(objectname) %(committerdate:unix) %(refname:strip=2)', 'refs/heads',
    ], { cwd: dir, timeoutMs: READ_TIMEOUT_MS });
    const match = /^([0-9a-f]{40,64}) (\d+) (.+)$/m.exec(stdout);
    return match ? { sha: match[1], at: new Date(Number(match[2]) * 1000), branch: match[3].trim() } : null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
