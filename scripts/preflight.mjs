#!/usr/bin/env node
/**
 * preflight.mjs — the one check to run before a change is called done.
 *
 *   npm run preflight              run what CI would run for what changed
 *   npm run preflight -- --list    show the plan and why, run nothing
 *   npm run preflight -- --all     run every check
 *   npm run preflight -- ci [sha]  after the push: wait for that exact commit's CI
 *
 * Why it exists: CI kept going red on checks that already existed and simply
 * were not run before the push — a guard test in a suite the author ran only a
 * part of, a test file that was never registered, a browser test nobody thought
 * a change could reach. Each check below is the command a CI job runs
 * (CI_JOBS maps them; a test keeps that map equal to ci.yml), chosen from the
 * files that changed, including the tests in OTHER workspaces that read them.
 *
 * What it cannot run here it says so, by name: the Windows axis, Postgres
 * without a scratch database, the browser suite without a browser. Those are
 * judged by CI only — `preflight ci` waits for that verdict, and nothing is
 * deployed or published from a commit whose CI did not pass
 * (scripts/ci-revision-gate.mjs).
 *
 * The pre-push hook (.githooks/pre-push) runs `--hook`: the fast guards run on
 * every push, and each full check must have a recorded pass ("stamp") for the
 * exact file contents being pushed. A stamp is written when a check passes; it
 * records the blob id of every changed file the check depended on, so an edit
 * after the run invalidates it.
 *
 * No dependencies. Exports are pure where they can be and tested in
 * apps/server/test/preflight.test.mjs.
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { statfsSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ─── areas ───────────────────────────────────────────────────────────────

/**
 * A changed path belongs to one or more areas. `refs` is how a test file in
 * another workspace gives away that it reads this area.
 */
export const AREAS = {
  client: { paths: [/^apps\/client\//], refs: /apps\/client|\.\.\/client\/|\bclient\/src\b/ },
  server: { paths: [/^apps\/server\//], refs: /apps\/server|\.\.\/server\/|\bserver\/src\b/ },
  manager: { paths: [/^apps\/agent-manager\//], refs: /apps\/agent-manager|\.\.\/agent-manager\/|agent-manager\/src/ },
  android: { paths: [/^apps\/android\//], refs: /apps\/android/ },
  docs: { paths: [/^docs\//, /^[^/]+\.md$/], refs: null },
  repo: { paths: [], refs: /\.github\/|scripts\/|package-lock\.json|Dockerfile|\.npmrc|\.githooks/ },
};

const DEPENDENCY_FILE = /(^|\/)package(-lock)?\.json$/;
const BROWSER_INPUT = /^apps\/client\/(src\/|public\/|index\.html$|vite\.config|package\.json$|test\/[^/]*\.e2e\.mjs$|test\/playwright)/;

/** Areas a repo-relative path belongs to. Anything unclaimed is `repo`. */
export function areasOf(path) {
  const found = Object.entries(AREAS)
    .filter(([, area]) => area.paths.some((re) => re.test(path)))
    .map(([name]) => name);
  if (found.length === 0 || DEPENDENCY_FILE.test(path)) found.push('repo');
  return [...new Set(found)];
}

export function areasOfAll(paths) {
  return [...new Set(paths.flatMap(areasOf))].sort();
}

// ─── checks ──────────────────────────────────────────────────────────────

/**
 * CI job id (.github/workflows/ci.yml) → the preflight checks that stand for it
 * locally, and the `run:` lines of that job they reproduce. The parity test
 * fails when ci.yml gains a job that is missing here or changes one of these
 * commands — the plan below must then be brought back in line.
 */
export const CI_JOBS = {
  'android-release-tests': { checks: ['release-scripts'], runs: ['node --test scripts/test/android-release.test.mjs'] },
  'dependency-audit': {
    checks: ['repo-guards', 'advisories'],
    runs: [
      'node scripts/audit-install-scripts.mjs',
      'node scripts/audit-action-pins.mjs',
      'node scripts/audit-ci-branch-coverage.mjs',
      'node scripts/audit-cron-coverage.mjs',
      'node scripts/audit-published-deps.mjs --offline',
      'node scripts/audit-lockfile-advisories.mjs --audit-level=moderate --base=github-event',
    ],
  },
  'chat-join-grep-guard': { checks: ['server-guards'], runs: ['node --test --test-force-exit test/chat-room-join-cast-guard.test.mjs'] },
  'agent-manager-tests': {
    checks: ['manager-tests', 'manager-other-os'],
    runs: ['npm run build', "node --test --test-force-exit 'test/*.test.mjs'"],
  },
  'agent-manager-flake-repro': { checks: [], manual: 'workflow_dispatch only — collects flake samples, gates nothing' },
  'client-tests': { checks: ['client-guards', 'client-tests'], runs: ['npm test -w client'] },
  'ontology-graph-browser-smoke': {
    checks: ['client-browser', 'server-browser'],
    runs: ['npm run test:e2e:responsive -w client', 'npm run build -w server && npm run test:e2e:ontology -w client'],
  },
  'server-tests': { checks: ['server-tests'], runs: ['npm test'] },
  'postgres-dialect-matrix': { checks: ['server-postgres'], runs: ['npm run build -w server', 'npm run test:qa:pg'] },
};

const WORKSPACES = {
  client: { dir: 'apps/client', area: 'client' },
  manager: { dir: 'apps/agent-manager', area: 'manager' },
  server: { dir: 'apps/server', area: 'server' },
};

const step = (cmd, args, cwd = '.', extra = {}) => ({ cmd, args, cwd, ...extra });

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/** Lockfile paths of everything a workspace installs, found the way Node resolves it. */
function installedClosure(packages, dir) {
  const seen = new Set();
  const queue = [dir];
  const resolve = (from, name) => {
    let base = from;
    for (;;) {
      const candidate = `${base ? `${base}/` : ''}node_modules/${name}`;
      if (packages[candidate]) return packages[candidate].link ? packages[candidate].resolved : candidate;
      if (!base) return null;
      const at = base.lastIndexOf('node_modules/');
      base = at === -1 ? '' : base.slice(0, at).replace(/\/$/, '');
    }
  };
  while (queue.length) {
    const from = queue.pop();
    const entry = packages[from];
    if (!entry) continue;
    for (const field of DEP_FIELDS) {
      for (const name of Object.keys(entry[field] || {})) {
        const found = resolve(from, name);
        if (found && !seen.has(found)) {
          seen.add(found);
          queue.push(found);
        }
      }
    }
  }
  return seen;
}

/**
 * Workspaces whose installed dependency tree differs between two lockfiles
 * (pure). A bumped or added package can break any workspace that installs it,
 * however deep, without one line of that workspace changing — so those
 * workspaces run their whole suite. A lockfile that cannot be read counts as
 * "everything changed".
 */
export function workspacesWithChangedDeps(before, after) {
  const everything = Object.keys(WORKSPACES);
  const a = before?.packages;
  const b = after?.packages;
  if (!a || !b) return everything;
  const changed = new Set();
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!path.includes('node_modules/')) continue;
    const x = a[path];
    const y = b[path];
    if (!x || !y || x.version !== y.version || x.resolved !== y.resolved || x.integrity !== y.integrity) changed.add(path);
  }
  if (changed.size === 0) return [];
  return everything.filter((workspace) => {
    const { dir } = WORKSPACES[workspace];
    return [...installedClosure(a, dir), ...installedClosure(b, dir)].some((path) => changed.has(path));
  });
}

/**
 * The client's static guards: the `*-guard.test.mjs` files its `pretest` runs
 * (test registration, jsdom nodes in asserts, …). They scan files and finish in
 * seconds, which is what a pre-push hook can afford; the rest of `pretest` is
 * UI tests and belongs to the suite. Read from package.json, not listed here,
 * so a guard added to `pretest` is picked up. Empty when there are none.
 */
export function clientGuardFiles(root = ROOT) {
  try {
    const pretest = JSON.parse(readFileSync(join(root, 'apps/client/package.json'), 'utf8')).scripts?.pretest || '';
    return pretest.split(/\s+/).filter((token) => /^test\/[^/]+-guard\.test\.mjs$/.test(token));
  } catch {
    return [];
  }
}

/** Changes of these shapes can only affect the test files themselves. */
const TEST_ONLY = {
  client: /^apps\/client\/test\/[^/]+\.test\.mjs$/,
  manager: /^apps\/agent-manager\/test\/[^/]+\.test\.mjs$/,
  server: /^apps\/server\/test\/(.+\.test\.mjs|suites\/[^/]+\.txt)$/,
};

/**
 * When everything a change touches in a workspace is a test file, the files to
 * run instead of the whole suite (workspace-relative; deleted ones dropped).
 * `null` when the change reaches source, a helper or a config.
 */
export function ownTestFiles(workspace, changed, { exists = (path) => existsSync(join(ROOT, path)) } = {}) {
  const { dir, area } = WORKSPACES[workspace];
  const own = changed.filter((path) => areasOf(path).includes(area));
  if (!own.every((path) => TEST_ONLY[workspace].test(path))) return null;
  return own.filter((path) => path.endsWith('.test.mjs') && exists(path)).map((path) => path.slice(dir.length + 1));
}

/** Test files of a workspace (unit tests only — browser files are another check). */
export function workspaceTestFiles(workspace, root = ROOT) {
  const base = join(root, WORKSPACES[workspace].dir, 'test');
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.test\.mjs$/.test(entry.name)) out.push(full);
    }
  };
  walk(base);
  return out.sort();
}

/**
 * Test files in `workspace` that read the changed files of other areas.
 * Code areas match by area (a guard that scans the whole tree has no file name
 * to match). Docs match by the changed file — hundreds of tests mention `docs/`
 * in a comment — or by a test that lists a docs directory.
 */
export function crossTestFiles(workspace, changed, { root = ROOT, read = (file) => readFileSync(file, 'utf8'), only = () => true } = {}) {
  const own = WORKSPACES[workspace].area;
  const foreign = changed.filter((path) => !areasOf(path).includes(own));
  if (foreign.length === 0) return [];
  const areas = areasOfAll(foreign).filter((area) => area !== own);
  const docPaths = foreign.filter((path) => areasOf(path).includes('docs'));
  const base = join(root, WORKSPACES[workspace].dir);
  const hits = [];
  for (const file of workspaceTestFiles(workspace, root)) {
    // `only` takes the repo-relative path: the hook passes "is in the pushed
    // commit", so another session's uncommitted test file cannot change what
    // this push needs.
    if (!only(file.slice(root.length + 1).split('\\').join('/'))) continue;
    let text;
    try {
      text = read(file);
    } catch {
      continue;
    }
    const byArea = areas.some((area) => AREAS[area].refs && AREAS[area].refs.test(text));
    const byDoc = docPaths.some((path) => text.includes(path) || text.includes(path.split('/').pop()))
      || (docPaths.length > 0 && /readdirSync/.test(text) && /['"`/]docs['"`/]/.test(text));
    if (byArea || byDoc) hits.push(file.slice(base.length + 1).split('\\').join('/'));
  }
  return hits;
}

/**
 * Decide what to run for a set of changed paths (pure apart from reading test
 * files through `cross`).
 *
 * `caps`: { browser, postgres, platform }.
 * `depsChanged`: workspaces whose installed dependencies changed
 *   (workspacesWithChangedDeps) — planned as if their source had changed.
 * Returns checks: { id, title, tier, areas, steps?, unavailable?, variant?, files?, deps? }.
 *   tier 'guard' — seconds, run on every push by the hook
 *   tier 'full'  — a suite; needs a recorded pass for the pushed contents
 *   variant 'cross' — not the whole suite: only `files`, the tests this change
 *     can affect (its own changed test files, and tests that read the changed
 *     files of other areas)
 *   deps — the recorded pass also depends on the dependency files
 * `unavailable` (a reason) means: cannot run on this machine, CI judges it.
 */
export function planChecks(changed, {
  caps = {}, all = false,
  cross = (workspace) => crossTestFiles(workspace, changed),
  ownTests = (workspace) => ownTestFiles(workspace, changed),
  guardFiles = () => clientGuardFiles(),
  depsChanged = [],
} = {}) {
  if (all) {
    cross = () => [];
    ownTests = () => null;
  }
  const areas = all ? Object.keys(AREAS) : areasOfAll(changed);
  // A workspace whose installed dependencies changed is treated like one whose
  // source changed: whole suite, and its recorded pass depends on the lockfile.
  const depAreas = depsChanged.map((workspace) => WORKSPACES[workspace].area);
  const has = (area) => areas.includes(area) || depAreas.includes(area);
  const viaDeps = (workspace) => depsChanged.includes(workspace);
  const checks = [];
  const add = (check) => checks.push(check);
  const otherOs = caps.platform === 'win32' ? 'Linux' : 'Windows';

  if (has('repo')) {
    add({
      id: 'repo-guards', title: 'supply-chain and workflow guards', tier: 'guard', areas: ['repo'],
      steps: CI_JOBS['dependency-audit'].runs.slice(0, 5).map((run) => step('node', run.split(' ').slice(1))),
    });
  }
  if (has('repo') || has('android')) {
    add({
      id: 'release-scripts', title: 'release script tests', tier: 'guard', areas: ['repo', 'android'],
      steps: [step('node', ['--test', 'scripts/test/android-release.test.mjs'])],
    });
  }
  if (all || changed.some((path) => DEPENDENCY_FILE.test(path))) {
    add({
      id: 'advisories', title: 'advisories on dependency versions this change brings in', tier: 'full', areas: ['repo'],
      steps: [step('node', ['scripts/audit-lockfile-advisories.mjs', '--audit-level=moderate', '--base=origin/main'])],
    });
  }

  // Per workspace: the whole suite when its source changed; when only its test
  // files changed, or only other areas did, the test files that can be affected.
  const subset = (workspace) => {
    if (viaDeps(workspace)) return null;
    const own = areas.includes(WORKSPACES[workspace].area) ? ownTests(workspace) : [];
    if (own === null) return null;
    return [...new Set([...own, ...cross(workspace)])].sort();
  };
  const sourceChanged = (workspace) => viaDeps(workspace) || (areas.includes(WORKSPACES[workspace].area) && ownTests(workspace) === null);

  // client
  if (has('client')) {
    const guards = guardFiles();
    add({
      id: 'client-guards', title: 'client static guards (test registration, jsdom nodes in asserts, …)', tier: 'guard', areas: ['client'],
      // No guard file found in `pretest`: run all of it rather than nothing.
      steps: [guards.length
        ? step('node', ['--import', 'tsx', '--test', '--test-force-exit', ...guards], 'apps/client')
        : step('npm', ['run', 'pretest', '-w', 'client'])],
    });
  }
  const clientFiles = subset('client');
  if (clientFiles === null) {
    add({ id: 'client-tests', title: 'client unit + interaction tests', tier: 'full', areas: ['client'], deps: viaDeps('client'), steps: [step('npm', ['test', '-w', 'client'])] });
  } else if (clientFiles.length) {
    add({
      id: 'client-tests', title: `client tests this change can affect (${clientFiles.length})`, tier: 'full', variant: 'cross', files: clientFiles, areas,
      steps: [step('node', ['--import', 'tsx', '--test', '--test-force-exit', ...clientFiles], 'apps/client')],
    });
  }
  const noBrowser = caps.browser ? '' : 'no Playwright Chromium on this machine (npx playwright install chromium)';
  const browserInput = all || viaDeps('client') || changed.some((path) => BROWSER_INPUT.test(path));
  if (browserInput) {
    add({
      id: 'client-browser', title: 'browser tests of the work pages', tier: 'full', areas: ['client'], heavy: true, deps: viaDeps('client'),
      unavailable: noBrowser,
      steps: [step('npm', ['run', 'test:e2e:responsive', '-w', 'client'])],
    });
  }
  // The ontology graph test drives the browser against the real server build,
  // so a server source change reaches it too.
  if (browserInput || sourceChanged('server')) {
    add({
      id: 'server-browser', title: 'browser test against the real server (ontology graph)', tier: 'full', areas: ['client', 'server'], heavy: true,
      deps: viaDeps('client') || viaDeps('server'),
      unavailable: noBrowser,
      steps: [step('npm', ['run', 'build', '-w', 'server']), step('npm', ['run', 'test:e2e:ontology', '-w', 'client'], '.', { remoteRef: true })],
    });
  }

  // agent-manager
  const managerFiles = subset('manager');
  if (managerFiles === null) {
    add({
      id: 'manager-tests', title: 'agent-manager tests', tier: 'full', areas: ['manager'], heavy: true, deps: viaDeps('manager'),
      steps: [
        step('npm', ['run', 'build'], 'apps/agent-manager'),
        step('node', ['--test', '--test-force-exit', 'test/*.test.mjs'], 'apps/agent-manager'),
      ],
    });
  } else if (managerFiles.length) {
    add({
      id: 'manager-tests', title: `agent-manager tests this change can affect (${managerFiles.length})`, tier: 'full', variant: 'cross', files: managerFiles, heavy: true, areas,
      steps: [
        step('npm', ['run', 'build'], 'apps/agent-manager'),
        step('node', ['--test', '--test-force-exit', ...managerFiles], 'apps/agent-manager'),
      ],
    });
  }
  if (has('manager')) {
    add({
      id: 'manager-other-os', title: `agent-manager tests on ${otherOs}`, tier: 'full', areas: ['manager'],
      unavailable: `needs a ${otherOs} machine`,
    });
  }

  // server
  if (has('server') || has('repo')) {
    add({
      id: 'server-guards', title: 'server static guards (join casts, test registration)', tier: 'guard', areas: ['server', 'repo'],
      steps: [step('node', ['--test', '--test-force-exit', 'test/chat-room-join-cast-guard.test.mjs', 'test/test-registration-completeness.test.mjs'], 'apps/server')],
    });
  }
  const serverFiles = subset('server');
  if (serverFiles === null) {
    add({ id: 'server-tests', title: 'server full test suite (sqlite)', tier: 'full', areas: ['server'], heavy: true, deps: viaDeps('server'), steps: [step('npm', ['test'], 'apps/server')] });
  } else if (serverFiles.length) {
    add({
      id: 'server-tests', title: `server tests this change can affect (${serverFiles.length})`, tier: 'full', variant: 'cross', files: serverFiles, heavy: true, areas,
      steps: [step('npm', ['run', 'build'], 'apps/server'), step('node', ['test/run-suite.mjs', ...serverFiles], 'apps/server')],
    });
  }
  if (has('server')) {
    add({
      id: 'server-postgres', title: 'server contract flows on PostgreSQL', tier: 'full', areas: ['server'], heavy: true, deps: viaDeps('server'),
      unavailable: caps.postgres ? '' : 'no scratch PostgreSQL (set PREFLIGHT_PG_URL to a database the tests may overwrite)',
      steps: [step('npm', ['run', 'build', '-w', 'server']), step('npm', ['run', 'test:qa:pg'], 'apps/server', { postgres: true })],
    });
  }
  return checks;
}

// ─── stamps ──────────────────────────────────────────────────────────────

/** Changed paths a check's result depends on. */
export function relevantPaths(check, changed) {
  return changed.filter((path) => areasOf(path).some((area) => check.areas.includes(area)) || (check.deps && DEPENDENCY_FILE.test(path)));
}

/**
 * Does a recorded pass cover this check for the contents being pushed?
 * Every changed file the check depends on must have had exactly this content
 * when the check passed. A full-suite pass covers a "tests that read the
 * changed files" requirement; the reverse does not hold. A subset pass covers a
 * subset requirement only when it ran every file now required.
 */
export function stampCovers(stamp, check, changed, blobOf) {
  if (!stamp || stamp.check !== check.id || stamp.passed !== true) return false;
  if (check.variant !== 'cross' && stamp.variant === 'cross') return false;
  if (check.variant === 'cross' && stamp.variant === 'cross') {
    const ran = new Set(stamp.files || []);
    if (!(check.files || []).every((file) => ran.has(file))) return false;
  }
  return relevantPaths(check, changed).every((path) => {
    const pushed = blobOf(path);
    // `inputs` is the file as the suite saw it; `head` is the file as it was
    // committed at that moment. They differ when the working tree also held
    // someone else's uncommitted edit to the same file — in a checkout shared
    // by several sessions that is normal, and the committed content is what is
    // being pushed.
    return pushed !== undefined && (stamp.inputs?.[path] === pushed || stamp.head?.[path] === pushed);
  });
}

/**
 * What the hook decides for one push (pure): which planned checks still have to
 * run before this exact content may be pushed.
 */
export function evaluatePush({ checks, changed, stamps, blobOf }) {
  const missing = [];
  const covered = [];
  const ciOnly = [];
  for (const check of checks) {
    if (check.tier !== 'full') continue;
    if (check.unavailable) ciOnly.push(check);
    else if (stamps.some((stamp) => stampCovers(stamp, check, changed, blobOf))) covered.push(check);
    else missing.push(check);
  }
  return { missing, covered, ciOnly };
}

/** `<local ref> <local sha> <remote ref> <remote sha>` lines git feeds a pre-push hook. */
export function parsePushLines(text) {
  return String(text || '').split('\n').map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 4)
    .map(([localRef, localSha, remoteRef, remoteSha]) => ({ localRef, localSha, remoteRef, remoteSha }));
}

/** The lines of a test run worth showing first: failing tests and their first error. */
export function extractFailures(output, limit = 40) {
  const lines = String(output || '').split('\n');
  const picked = [];
  for (let i = 0; i < lines.length && picked.length < limit; i += 1) {
    const line = lines[i];
    if (/^\s*(not ok\b|✖|FAIL\b|\[FAIL\]|Error:|AssertionError|\s+\d+\) )/.test(line) || /\bfailed\b.*\(\d+(\.\d+)?m?s\)/.test(line)) {
      picked.push(line.trimEnd());
    }
  }
  return picked;
}

// ─── git ─────────────────────────────────────────────────────────────────

function git(args, { root = ROOT, input } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}

function stateDir(root = ROOT) {
  const common = git(['rev-parse', '--git-common-dir'], { root });
  if (!common.ok) throw new Error('not inside a git repository');
  return join(resolve(root, common.out), 'awb-preflight');
}

/** Everything not yet on origin/main: unpushed commits, staged, unstaged, untracked. */
export function workingChanges({ root = ROOT, base = 'origin/main', committedOnly = false } = {}) {
  const mergeBase = git(['merge-base', base, 'HEAD'], { root });
  if (!mergeBase.ok) throw new Error(`cannot find a common commit with ${base} — fetch it first (git fetch origin)`);
  const list = (args) => {
    const result = git(args, { root });
    return result.ok && result.out ? result.out.split('\n') : [];
  };
  const committed = list(['diff', '--name-only', `${mergeBase.out}..HEAD`]);
  if (committedOnly) return { base: mergeBase.out, paths: [...new Set(committed)].sort(), uncommitted: [] };
  const tracked = list(['diff', '--name-only', mergeBase.out]);
  const untracked = list(['ls-files', '--others', '--exclude-standard']);
  const uncommitted = [...new Set([...list(['diff', '--name-only', 'HEAD']), ...untracked])].sort();
  return { base: mergeBase.out, paths: [...new Set([...committed, ...tracked, ...untracked])].sort(), uncommitted };
}

/** Blob id of a path as it is on disk now ('deleted' when it is gone). */
function worktreeBlobs(paths, root = ROOT) {
  const present = paths.filter((path) => existsSync(join(root, path)) && statSync(join(root, path)).isFile());
  const out = Object.fromEntries(paths.map((path) => [path, 'deleted']));
  if (present.length) {
    const hashed = git(['hash-object', '--stdin-paths'], { root, input: `${present.join('\n')}\n` });
    if (!hashed.ok) throw new Error(`git hash-object failed: ${hashed.err}`);
    hashed.out.split('\n').forEach((sha, i) => { out[present[i]] = sha; });
  }
  return out;
}

/** Blob id of a path in a commit ('deleted' when the commit does not have it). */
function commitBlobs(sha, paths, root = ROOT) {
  const out = Object.fromEntries(paths.map((path) => [path, 'deleted']));
  if (!paths.length) return out;
  const listed = git(['ls-tree', '-r', '-z', sha, '--', ...paths], { root });
  for (const entry of listed.out.split('\0')) {
    const match = entry.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
    if (match) out[match[2]] = match[1];
  }
  return out;
}

const LOCKFILE = 'package-lock.json';

/** Which workspaces a lockfile change reaches; `[]` when the lockfile is not among the changed paths. */
function dependencyReach(paths, loadBefore, loadAfter) {
  if (!paths.includes(LOCKFILE)) return [];
  const parse = (load) => {
    try {
      return JSON.parse(load());
    } catch {
      return null;
    }
  };
  return workspacesWithChangedDeps(parse(loadBefore), parse(loadAfter));
}

function readStamps(root = ROOT) {
  const dir = join(stateDir(root), 'stamps');
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith('.json')).map((name) => {
    try {
      return JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function writeStamp(check, changed, blobs, root = ROOT) {
  const dir = join(stateDir(root), 'stamps');
  mkdirSync(dir, { recursive: true });
  const relevant = relevantPaths(check, changed);
  const inputs = Object.fromEntries(relevant.map((path) => [path, blobs[path]]));
  const stamp = {
    check: check.id, variant: check.variant || 'full', files: check.files || [], passed: true, at: new Date().toISOString(),
    inputs, head: commitBlobs('HEAD', relevant, root),
  };
  writeFileSync(join(dir, `${check.id}-${Date.now()}-${process.pid}.json`), `${JSON.stringify(stamp)}\n`);
  // Keep the directory small: the newest 60 are far more than any push needs.
  const all = readdirSync(dir).filter((name) => name.endsWith('.json')).sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
  for (const name of all.slice(60)) rmSync(join(dir, name), { force: true });
}

// ─── running ─────────────────────────────────────────────────────────────

/**
 * Environment for a check: what CI has, not what this shell happens to carry.
 * An agent session exports its own identity and server address; several
 * agent-manager tests read them and fail. Each run also gets its own temp
 * directory so test leftovers are removed with it. A push from a linked
 * worktree hands its hooks GIT_DIR, and a test that makes a repository of its
 * own in that directory would write to this one instead.
 */
export function checkEnv(env, { tmp, postgres = null, managerHome }) {
  const out = { ...env };
  for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) delete out[name];
  for (const name of ['AWB_SESSION_ID', 'AWB_SESSION_CLI', 'AWB_MANAGER_ID', 'AWB_API_KEY', 'AWB_URL']) delete out[name];
  out.TMPDIR = tmp;
  out.TMP = tmp;
  out.TEMP = tmp;
  out.AWB_AGENT_MANAGER_HOME = managerHome;
  if (postgres) Object.assign(out, postgres);
  return out;
}

/** PREFLIGHT_PG_URL → the DB_* variables the server tests read. */
export function postgresEnv(url) {
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol) || !parsed.pathname.slice(1)) return null;
  return {
    DB_TYPE: 'postgres',
    DB_HOST: parsed.hostname,
    DB_PORT: parsed.port || '5432',
    DB_USER: decodeURIComponent(parsed.username),
    DB_PASS: decodeURIComponent(parsed.password),
    DB_NAME: decodeURIComponent(parsed.pathname.slice(1)),
    NODE_ENV: 'test',
    MCP_DEV_MODE: 'true',
    AGENT_DEV_MODE: 'true',
  };
}

function detectCapabilities(env = process.env, root = ROOT) {
  let browser = false;
  if (env.CHROME_PATH && existsSync(env.CHROME_PATH)) browser = true;
  else {
    const probe = spawnSync(process.execPath, ['-e', "const { chromium } = require('@playwright/test'); process.stdout.write(chromium.executablePath())"], {
      cwd: join(root, 'apps/client'), encoding: 'utf8',
    });
    browser = probe.status === 0 && Boolean(probe.stdout) && existsSync(probe.stdout);
  }
  return { browser, postgres: Boolean(postgresEnv(env.PREFLIGHT_PG_URL)), platform: process.platform };
}

function runStep(one, { env, logFd, quiet }) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const line = `$ ${[one.cmd, ...one.args].join(' ')}   (in ${one.cwd})\n`;
    writeSync(logFd, line);
    const child = spawn(one.cmd, one.args, { cwd: join(ROOT, one.cwd), env, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const onData = (chunk) => {
      writeSync(logFd, chunk);
      tail = (tail + chunk.toString()).slice(-200_000);
      if (!quiet) process.stdout.write(chunk);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (error) => resolveRun({ code: 127, tail: `${tail}\n${error.message}`, ms: Date.now() - started }));
    child.on('close', (code, signal) => resolveRun({ code: code ?? 1, signal, tail, ms: Date.now() - started }));
  });
}

/** Identifies this boot where the OS tells us (Linux); '' elsewhere. */
function bootId() {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return '';
  }
}

/** Is the process that wrote a lock still there? (pure apart from `alive`) */
export function lockHolderAlive(holder, { boot = bootId(), alive } = {}) {
  if (!holder || !Number.isInteger(holder.pid)) return false;
  // A lock written before a reboot names a pid that now belongs to something else.
  if (holder.boot && boot && holder.boot !== boot) return false;
  return alive(holder.pid);
}

/** One heavy check at a time per repository: suites share ports and a dist directory. */
async function withHeavyLock(dir, label, fn) {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'heavy.lock');
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  };
  let announced = false;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, label, at: new Date().toISOString(), boot: bootId() }));
      closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = null;
      try {
        holder = JSON.parse(readFileSync(lock, 'utf8'));
      } catch { /* half-written — look again */ }
      if (holder && !lockHolderAlive(holder, { alive })) {
        rmSync(lock, { force: true });
        continue;
      }
      if (!announced) {
        console.log(`  waiting: another preflight is running a suite here (${holder ? `pid ${holder.pid}, ${holder.label}` : 'starting'})`);
        announced = true;
      }
      await new Promise((wake) => setTimeout(wake, 5000));
    }
  }
  const release = () => rmSync(lock, { force: true });
  process.once('exit', release);
  try {
    return await fn();
  } finally {
    release();
    process.removeListener('exit', release);
  }
}

/**
 * The ontology browser test builds its graph from this repository as the remote
 * serves it, at GITHUB_HEAD_REF or GITHUB_REF_NAME, else at HEAD. Before a push
 * HEAD is not on the remote and the fetch is refused ("not our ref"), so the
 * check could not pass at the one time it is needed. Such a step is given the
 * newest commit of this branch that the remote does have. CI sets the two
 * variables itself and is left alone.
 */
export function remoteRefEnv(env, pushedCommit) {
  if (!pushedCommit || env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME) return env;
  return { ...env, GITHUB_REF_NAME: pushedCommit };
}

async function runCheck(check, { env, dir, quiet }) {
  const logDir = join(dir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `${check.id}.log`);
  const logFd = openSync(logFile, 'w');
  const started = Date.now();
  try {
    for (const one of check.steps) {
      const plainEnv = one.postgres ? env.withPostgres : env.base;
      const stepEnv = one.remoteRef ? remoteRefEnv(plainEnv, env.pushedCommit) : plainEnv;
      const result = await runStep(one, { env: stepEnv, logFd, quiet });
      if (result.code !== 0) {
        return { check, passed: false, ms: Date.now() - started, logFile, failed: one, code: result.code, failures: extractFailures(result.tail), tail: result.tail };
      }
    }
    return { check, passed: true, ms: Date.now() - started, logFile };
  } finally {
    closeSync(logFd);
  }
}

const seconds = (ms) => (ms < 90_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 60_000).toFixed(1)}m`);

function printFailure(result) {
  const command = [result.failed.cmd, ...result.failed.args].join(' ');
  console.log(`\n✖ ${result.check.id} — ${result.check.title}`);
  console.log(`  command: ${command}   (in ${result.failed.cwd}, exit ${result.code})`);
  if (result.failures.length) {
    console.log('  what failed:');
    for (const line of result.failures) console.log(`    ${line}`);
  } else {
    console.log('  last output:');
    for (const line of result.tail.trimEnd().split('\n').slice(-15)) console.log(`    ${line}`);
  }
  console.log(`  full log: ${result.logFile}`);
}

function freeMegabytes(dir) {
  try {
    const stats = statfsSync(dir);
    return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
  } catch {
    return null;
  }
}

/**
 * The password manager's browser test starts a browser that keeps a Unix socket
 * this far below the temporary folder. The path of such a socket has at most
 * 107 characters; with a longer one the browser does not start, and the test
 * only says that the sign-in failed.
 */
const BROWSER_SOCKET = '/awb-site-browser-XXXXXX/org.chromium.Chromium.XXXXXX/SingletonSocket';
export const tmpTooLongForBrowser = (tmp) => tmp.length + BROWSER_SOCKET.length > 107;

async function runPlan(checks, { changed, blobs, quiet, record = true }) {
  const dir = stateDir();
  const tmp = join(os.tmpdir(), `awb-pf-${process.pid}`);
  if (process.platform === 'linux' && tmpTooLongForBrowser(tmp) && checks.some((check) => check.id === 'client-browser' && !check.unavailable)) {
    throw new Error(`the folder for temporary files (${os.tmpdir()}) has too long a path for the browser tests — set TMPDIR to a shorter one, such as /tmp`);
  }
  mkdirSync(tmp, { recursive: true });
  const cleanup = () => rmSync(tmp, { recursive: true, force: true });
  process.once('exit', cleanup);
  const free = freeMegabytes(tmp);
  if (free !== null && free < 1024) {
    throw new Error(`only ${free} MB free where temporary files go (${os.tmpdir()}) — the suites would fail for lack of space, not because of the change`);
  }
  const base = checkEnv(process.env, { tmp, managerHome: join(tmp, 'agent-manager-home') });
  const pushed = git(['merge-base', 'origin/main', 'HEAD']);
  const env = {
    base,
    withPostgres: checkEnv(process.env, { tmp, managerHome: join(tmp, 'agent-manager-home'), postgres: postgresEnv(process.env.PREFLIGHT_PG_URL) }),
    pushedCommit: pushed.ok ? pushed.out : '',
  };
  const results = [];
  try {
    for (const check of checks) {
      if (check.unavailable) {
        results.push({ check, skipped: check.unavailable });
        continue;
      }
      console.log(`\n▶ ${check.id} — ${check.title}`);
      const run = () => runCheck(check, { env, dir, quiet });
      const result = check.heavy ? await withHeavyLock(dir, check.id, run) : await run();
      results.push(result);
      if (result.passed) {
        console.log(`✔ ${check.id} (${seconds(result.ms)})`);
        if (record) writeStamp(check, changed, blobs);
      } else {
        printFailure(result);
      }
    }
  } finally {
    cleanup();
    process.removeListener('exit', cleanup);
  }
  return results;
}

/**
 * CI's Node major, and what to say when this host runs another one. A check
 * that passes here can still fail there: twice the browser job broke on Node 22
 * only, on module loading that Node 24 handles. Null when they match.
 */
export function nodeVersionNote(workflow, hostVersion = process.versions.node) {
  const majors = [...new Set([...workflow.matchAll(/^\s*node-version:\s*['"]?(\d+)/gm)].map((match) => match[1]))];
  const host = hostVersion.split('.')[0];
  if (!majors.length || majors.includes(host)) return null;
  return `Node: these checks run on v${hostVersion} here; CI runs Node ${majors.join(' and ')}. `
    + `To run them on CI's version, put a Node ${majors[0]} first in PATH and run preflight again.`;
}

function ciNodeNote() {
  try {
    return nodeVersionNote(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
  } catch {
    return null;
  }
}

function summarize(results) {
  const failed = results.filter((r) => r.passed === false);
  const passed = results.filter((r) => r.passed === true);
  const skipped = results.filter((r) => r.skipped);
  console.log('\n── preflight ──────────────────────────────────────────');
  for (const r of passed) console.log(`  pass      ${r.check.id}  (${seconds(r.ms)})`);
  for (const r of failed) console.log(`  FAIL      ${r.check.id}  — ${[r.failed.cmd, ...r.failed.args].join(' ').slice(0, 90)}`);
  for (const r of skipped) console.log(`  CI only   ${r.check.id}  — ${r.skipped}`);
  if (skipped.length) {
    console.log('\n  The "CI only" checks did not run here. After the push, wait for the verdict on that exact commit:');
    console.log('    npm run preflight -- ci');
  }
  const nodeNote = passed.length ? ciNodeNote() : null;
  if (nodeNote) console.log(`\n  ${nodeNote}`);
  if (failed.length) console.log(`\n  ${failed.length} check(s) failed. Nothing above is a pass until they are fixed and this is run again.`);
  else if (passed.length) console.log('\n  Everything that can run here passed. CI on the pushed commit is still the verdict that deploys and publishes wait for.');
  return failed.length === 0 ? 0 : 1;
}

function describePlan(checks, changed, areas, uncommitted, depsChanged = []) {
  console.log(`changed files: ${changed.length}  (areas: ${areas.join(', ') || 'none'})`);
  if (depsChanged.length) console.log(`installed dependencies changed for: ${depsChanged.join(', ')} — their whole suites run`);
  for (const path of changed.slice(0, 12)) console.log(`  ${path}`);
  if (changed.length > 12) console.log(`  … ${changed.length - 12} more`);
  if (uncommitted.length) {
    console.log(`\nnote: ${uncommitted.length} of these are not committed. In a checkout shared with other sessions some may not be yours —`);
    console.log('      the suites run against the working tree as it is. Use --committed to plan from unpushed commits only.');
  }
  console.log('\nplan:');
  for (const check of checks) {
    const where = check.unavailable ? `CI only — ${check.unavailable}` : check.tier === 'guard' ? 'guard' : 'suite';
    console.log(`  ${check.id.padEnd(18)} ${check.title}  [${where}]`);
  }
  if (!checks.length) console.log('  (nothing to run)');
  const nodeNote = checks.some((check) => !check.unavailable) ? ciNodeNote() : null;
  if (nodeNote) console.log(`\n${nodeNote}`);
}

// ─── modes ───────────────────────────────────────────────────────────────

async function modeRun(options) {
  const caps = detectCapabilities();
  const { base, paths, uncommitted } = options.all ? { base: '', paths: [], uncommitted: [] } : workingChanges({ committedOnly: options.committed });
  const depsChanged = dependencyReach(
    paths,
    () => git(['show', `${base}:${LOCKFILE}`]).out,
    () => (options.committed ? git(['show', `HEAD:${LOCKFILE}`]).out : readFileSync(join(ROOT, LOCKFILE), 'utf8')),
  );
  let checks = planChecks(paths, { caps, all: options.all, depsChanged });
  if (options.only) checks = checks.filter((check) => options.only.includes(check.id));
  if (options.skip) checks = checks.filter((check) => !options.skip.includes(check.id));
  // The full client suite runs its guards first; do not run them twice.
  if (checks.some((check) => check.id === 'client-tests' && check.variant !== 'cross')) checks = checks.filter((check) => check.id !== 'client-guards');
  describePlan(checks, paths, options.all ? Object.keys(AREAS) : areasOfAll(paths), uncommitted, depsChanged);
  if (options.list) return 0;
  if (!checks.length) {
    console.log('\nNothing changed against origin/main, so there is nothing to check.');
    return 0;
  }
  const blobs = worktreeBlobs(paths);
  const results = await runPlan(checks, { changed: paths, blobs, quiet: !options.verbose, record: !options.all });
  if (options.skip) console.log(`\n  skipped on request (no pass recorded): ${options.skip.join(', ')}`);
  return summarize(results);
}

async function modeHook(stdinText) {
  const pushes = parsePushLines(stdinText).filter((push) => push.remoteRef.startsWith('refs/heads/') && !/^0+$/.test(push.localSha));
  if (!pushes.length) return 0;
  const caps = detectCapabilities();
  let status = 0;
  for (const push of pushes) {
    let base = '';
    if (!/^0+$/.test(push.remoteSha) && git(['cat-file', '-e', `${push.remoteSha}^{commit}`]).ok) {
      base = git(['merge-base', push.remoteSha, push.localSha]).out;
    }
    if (!base) base = git(['merge-base', 'origin/main', push.localSha]).out;
    if (!base) {
      console.log(`preflight: cannot find what ${push.remoteRef} already has — skipping the check for this push.`);
      continue;
    }
    const diff = git(['diff', '--name-only', `${base}..${push.localSha}`]);
    const changed = diff.out ? diff.out.split('\n') : [];
    if (!changed.length) continue;

    // Tests in other workspaces are found by reading the working tree; a push
    // of exactly what is checked out is the normal case.
    const listed = git(['ls-tree', '-r', '--name-only', push.localSha, '--', ...Object.values(WORKSPACES).map((workspace) => `${workspace.dir}/test`)]);
    const inPush = new Set(listed.out.split('\n'));
    const depsChanged = dependencyReach(
      changed,
      () => git(['show', `${base}:${LOCKFILE}`]).out,
      () => git(['show', `${push.localSha}:${LOCKFILE}`]).out,
    );
    const checks = planChecks(changed, {
      caps,
      depsChanged,
      cross: (workspace) => crossTestFiles(workspace, changed, { only: (file) => inPush.has(file) }),
      ownTests: (workspace) => ownTestFiles(workspace, changed, { exists: (file) => inPush.has(file) }),
    });
    const pushed = commitBlobs(push.localSha, changed);
    const blobOf = (path) => pushed[path];
    console.log(`preflight: ${push.remoteRef.replace('refs/heads/', '')} ← ${push.localSha.slice(0, 8)} (${changed.length} files)`);

    const guards = checks.filter((check) => check.tier === 'guard');
    const dirty = git(['status', '--porcelain', '--untracked-files=no', '--', ...changed]).out;
    if (dirty) {
      console.log('preflight: files in this push also have uncommitted edits — guards run against the working tree, not the pushed content:');
      for (const line of dirty.split('\n').slice(0, 8)) console.log(`    ${line}`);
    }
    if (guards.length) {
      const results = await runPlan(guards, { changed, blobs: pushed, quiet: true, record: false });
      if (results.some((result) => result.passed === false)) status = 1;
    }

    const verdict = evaluatePush({ checks, changed, stamps: readStamps(), blobOf });
    if (verdict.missing.length) {
      status = 1;
      console.log('\npreflight: these checks have no recorded pass for the content being pushed:');
      for (const check of verdict.missing) console.log(`    ${check.id.padEnd(18)} ${check.title}`);
      console.log('\n  Run them, then push again:');
      console.log(`    npm run preflight -- --committed --only ${verdict.missing.map((check) => check.id).join(',')}`);
      console.log('  A pass is recorded for the exact file contents, so run it after the last edit.');
    }
    for (const check of verdict.ciOnly) console.log(`preflight: CI only — ${check.id}: ${check.unavailable}`);
    if (verdict.ciOnly.length) console.log('preflight: after the push, `npm run preflight -- ci` waits for the verdict on this commit.');
  }
  if (status !== 0) console.log('\npreflight: push stopped. CI runs these same checks on the pushed commit, and nothing is deployed or published until they pass there.');
  return status;
}

async function modeCi(args) {
  const sha = args.find((arg) => !arg.startsWith('--')) || 'HEAD';
  const gate = join(ROOT, 'scripts/ci-revision-gate.mjs');
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || spawnSync('gh', ['auth', 'token'], { encoding: 'utf8' }).stdout?.trim() || '';
  const result = spawnSync(process.execPath, [gate, 'wait', '--sha', sha, '--git-dir', ROOT, ...args.filter((arg) => arg.startsWith('--'))], {
    stdio: 'inherit', env: { ...process.env, ...(token ? { GITHUB_TOKEN: token } : {}) },
  });
  return result.status ?? 4;
}

function parseOptions(argv) {
  const options = { list: false, all: false, committed: false, verbose: false, hook: false };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') options.list = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--committed') options.committed = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--hook') options.hook = true;
    else if (arg === '--only' || arg === '--skip') {
      options[arg.slice(2)] = String(argv[i + 1] || '').split(',').filter(Boolean);
      i += 1;
    } else if (arg.startsWith('--only=') || arg.startsWith('--skip=')) {
      const [name, value] = arg.slice(2).split('=');
      options[name] = value.split(',').filter(Boolean);
    } else rest.push(arg);
  }
  return { options, rest };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'ci') return modeCi(argv.slice(1));
  const { options, rest } = parseOptions(argv);
  if (rest.length) {
    console.error(`unknown argument: ${rest[0]}\nusage: npm run preflight [-- --list | --all | --committed | --only a,b | --skip a,b | --verbose | ci [sha]]`);
    return 2;
  }
  if (options.hook) {
    // A hook that breaks must not strand every push: report and let it through.
    try {
      return await modeHook(readFileSync(0, 'utf8'));
    } catch (error) {
      console.log(`preflight: the hook itself failed (${error?.message || error}) — not blocking the push. Run \`npm run preflight\` by hand.`);
      return 0;
    }
  }
  try {
    return await modeRun(options);
  } catch (error) {
    console.error(`preflight: ${error?.message || error}`);
    return 2;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) main().then((code) => process.exit(code));
