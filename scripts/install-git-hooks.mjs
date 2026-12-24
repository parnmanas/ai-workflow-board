#!/usr/bin/env node
/**
 * install-git-hooks.mjs — point this clone's git hooks at .githooks/.
 *
 * Runs from the root `prepare` script, so `npm install` in a development clone
 * is enough to get the pre-push preflight (scripts/preflight.mjs). It only ever
 * sets `core.hooksPath` in this clone's own config, and does nothing:
 *   - in CI (no one pushes from there),
 *   - outside a git work tree (a tarball, a container build),
 *   - when core.hooksPath already points somewhere else (someone chose that;
 *     pointing at the default .git/hooks is not a choice of somewhere else),
 *   - when .git/hooks holds a hook other than pre-push — it would silently stop
 *     running. The existing pre-push hook is kept: .githooks/pre-push calls it.
 *
 * It never fails an install: any problem is printed and the exit code stays 0.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_PATH = '.githooks';

function git(args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout || '').trim() };
}

/** Active hooks in a hooks directory that .githooks does not carry forward. */
export function strandedHooks(names, { isExecutable = () => true } = {}) {
  return names
    .filter((name) => !name.endsWith('.sample') && name !== 'pre-push')
    .filter((name) => isExecutable(name));
}

/** What to do, given what the clone looks like (pure). */
export function decideInstall({ ci, insideWorkTree, currentHooksPath, stranded }) {
  if (ci) return { action: 'skip', reason: 'CI' };
  if (!insideWorkTree) return { action: 'skip', reason: 'not a git work tree' };
  if (currentHooksPath === HOOKS_PATH) return { action: 'none', reason: 'already installed' };
  if (currentHooksPath) return { action: 'skip', reason: `core.hooksPath is already set to ${currentHooksPath}` };
  if (stranded.length) return { action: 'skip', reason: `.git/hooks has hooks that would stop running: ${stranded.join(', ')}` };
  return { action: 'install' };
}

export function install() {
  const env = process.env;
  const insideWorkTree = existsSync(join(root, HOOKS_PATH, 'pre-push')) && git(['rev-parse', '--is-inside-work-tree']).out === 'true'
    // A clone nested inside another repository must not rewrite the outer one.
    && git(['rev-parse', '--show-toplevel']).out === root;
  let stranded = [];
  let currentHooksPath = '';
  if (insideWorkTree) {
    const hooksDir = resolve(root, git(['rev-parse', '--git-common-dir']).out, 'hooks');
    currentHooksPath = git(['config', '--local', '--get', 'core.hooksPath']).out;
    // Spelled out or not, the default directory is the default.
    if (currentHooksPath && currentHooksPath !== HOOKS_PATH && resolve(root, currentHooksPath) === hooksDir) currentHooksPath = '';
    try {
      stranded = strandedHooks(readdirSync(hooksDir), {
        isExecutable: (name) => {
          const mode = statSync(join(hooksDir, name)).mode;
          return statSync(join(hooksDir, name)).isFile() && (process.platform === 'win32' || (mode & 0o111) !== 0);
        },
      });
    } catch { /* no hooks directory */ }
  }
  const decision = decideInstall({
    ci: Boolean(env.CI || env.GITHUB_ACTIONS),
    insideWorkTree,
    currentHooksPath,
    stranded,
  });
  if (decision.action === 'install') {
    const set = git(['config', '--local', 'core.hooksPath', HOOKS_PATH]);
    console.log(set.ok
      ? `git hooks: pre-push preflight enabled (core.hooksPath=${HOOKS_PATH}).`
      : 'git hooks: could not set core.hooksPath — run `git config core.hooksPath .githooks` to enable the pre-push preflight.');
  } else if (decision.action === 'skip' && decision.reason !== 'CI' && decision.reason !== 'not a git work tree') {
    console.log(`git hooks: pre-push preflight not enabled — ${decision.reason}. Enable it with \`git config core.hooksPath ${HOOKS_PATH}\`.`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    install();
  } catch (error) {
    console.log(`git hooks: not installed (${error?.message || error}).`);
  }
}
