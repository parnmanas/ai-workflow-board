// scripts/preflight.mjs picks, from the files that changed, the checks CI would
// run — and the pre-push hook lets a push through only when each of them has a
// recorded pass for the exact content being pushed.
//
// Two ways this can rot without anyone noticing, both pinned here:
//   - ci.yml gains a job, or changes a command, and preflight keeps running the
//     old set: it stays green while CI goes red on something it never ran.
//   - a recorded pass keeps counting after the file it judged was edited.
//
// No app boot and no network: planning and the push decision are pure.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  CI_JOBS,
  areasOf,
  areasOfAll,
  checkEnv,
  crossTestFiles,
  ownTestFiles,
  clientGuardFiles,
  nodeVersionNote,
  remoteRefEnv,
  workspacesWithChangedDeps,
  lockHolderAlive,
  evaluatePush,
  extractFailures,
  parsePushLines,
  planChecks,
  postgresEnv,
  relevantPaths,
  stampCovers,
  tmpTooLongForBrowser,
} from '../../../scripts/preflight.mjs';
import { decideInstall, strandedHooks } from '../../../scripts/install-git-hooks.mjs';
import { jobConditions } from '../../../scripts/audit-cron-coverage.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CI_YML = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');

const CAPS = { browser: true, postgres: true, platform: 'linux' };
const noCross = () => [];
const ids = (checks) => checks.map((check) => check.id);

// ─── parity with CI ──────────────────────────────────────────────────────

/** The text of one job in ci.yml, from its key to the next job key. */
function jobBlock(job) {
  const lines = CI_YML.split('\n');
  const start = lines.findIndex((line) => line === `  ${job}:`);
  assert.ok(start >= 0, `job ${job} not found in ci.yml`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('every CI job has a preflight counterpart, and nothing maps to a job that is gone', () => {
  const ciJobs = Object.keys(jobConditions(CI_YML)).sort();
  assert.ok(ciJobs.length > 5, `only ${ciJobs.length} jobs read from ci.yml — the parser is broken`);
  assert.deepEqual(
    Object.keys(CI_JOBS).sort(),
    ciJobs,
    'ci.yml and CI_JOBS in scripts/preflight.mjs list different jobs — add the new job to the preflight plan ' +
      '(or mark it manual with a reason) so local runs keep covering what CI runs',
  );
});

test('the commands preflight reproduces are still the commands CI runs', () => {
  for (const [job, entry] of Object.entries(CI_JOBS)) {
    if (entry.manual) {
      assert.ok(entry.manual.length > 10, `${job} is marked manual without a reason`);
      continue;
    }
    const block = jobBlock(job);
    for (const run of entry.runs) {
      assert.ok(
        block.includes(`run: ${run}`),
        `ci.yml job ${job} no longer runs \`${run}\` — update CI_JOBS and the matching check in scripts/preflight.mjs`,
      );
    }
  }
});

test('every check named in CI_JOBS is planned when everything runs, and every planned check belongs to a CI job', () => {
  const planned = ids(planChecks([], { caps: CAPS, all: true }));
  const named = Object.values(CI_JOBS).flatMap((entry) => entry.checks);
  assert.deepEqual([...new Set(named)].sort(), [...new Set(planned)].sort());
});

test('each planned command is one of the CI commands for its job (no private variants)', () => {
  const checks = planChecks([], { caps: CAPS, all: true });
  const allowed = new Map();
  for (const entry of Object.values(CI_JOBS)) {
    for (const id of entry.checks) allowed.set(id, [...(allowed.get(id) || []), ...(entry.runs || [])]);
  }
  // Commands that exist only locally, each for a stated reason.
  const localOnly = new Set([
    'npm run pretest -w client', // fallback when `pretest` names no guard file
    'node --test --test-force-exit test/chat-room-join-cast-guard.test.mjs test/test-registration-completeness.test.mjs', // two guards in one process
    'node scripts/audit-lockfile-advisories.mjs --audit-level=moderate --base=origin/main', // CI takes the base from the event
    'npm run build -w server', // ci.yml chains it with && before the ontology test
    'npm run test:e2e:ontology -w client',
  ]);
  // The client guards are a subset of what `npm test -w client` runs first (its `pretest`).
  const pretest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/client/package.json'), 'utf8')).scripts.pretest.split(/\s+/);
  const guardStep = checks.find((check) => check.id === 'client-guards').steps[0];
  assert.equal(guardStep.cwd, 'apps/client');
  const guardFiles = guardStep.args.filter((arg) => arg.startsWith('test/'));
  assert.ok(guardFiles.length >= 2, 'the client guards were not found in pretest');
  for (const file of guardFiles) assert.ok(pretest.includes(file), `${file} is not part of the client pretest`);
  for (const name of ['test/test-registration-guard.test.mjs', 'test/dom-node-assert-guard.test.mjs']) {
    assert.ok(guardFiles.includes(name), `${name} must run on every push — it is what kept failing in CI`);
  }

  for (const check of checks) {
    for (const step of check.steps || []) {
      if (step === guardStep) continue;
      const line = [step.cmd, ...step.args].join(' ');
      const quoted = line.replace('test/*.test.mjs', "'test/*.test.mjs'");
      const ok = (allowed.get(check.id) || []).some((run) => run === line || run === quoted) || localOnly.has(line);
      assert.ok(ok, `${check.id} runs \`${line}\`, which is not a ci.yml command for its job`);
    }
  }
});

// ─── areas and planning ──────────────────────────────────────────────────

test('areasOf: each path lands in its area; dependency files always count as repo', () => {
  assert.deepEqual(areasOf('apps/client/src/App.tsx'), ['client']);
  assert.deepEqual(areasOf('apps/server/src/main.ts'), ['server']);
  assert.deepEqual(areasOf('apps/agent-manager/src/main.ts'), ['manager']);
  assert.deepEqual(areasOf('apps/android/app/build.gradle'), ['android']);
  assert.deepEqual(areasOf('docs/tickets.md'), ['docs']);
  assert.deepEqual(areasOf('AGENTS.md'), ['docs']);
  assert.deepEqual(areasOf('.github/workflows/ci.yml'), ['repo']);
  assert.deepEqual(areasOf('scripts/preflight.mjs'), ['repo']);
  assert.deepEqual(areasOf('package-lock.json'), ['repo']);
  assert.deepEqual(areasOf('apps/client/package.json').sort(), ['client', 'repo']);
  assert.deepEqual(areasOf('.gitignore'), ['repo'], 'a path no area claims must not fall through unchecked');
  assert.deepEqual(areasOfAll(['apps/client/a.ts', 'docs/x.md']), ['client', 'docs']);
});

test('a client change runs the client guards, the whole client suite and the browser tests', () => {
  const checks = planChecks(['apps/client/src/play/PlayApp.tsx'], { caps: CAPS, cross: noCross });
  assert.deepEqual(ids(checks), ['client-guards', 'client-tests', 'client-browser', 'server-browser']);
  assert.equal(checks.find((c) => c.id === 'client-guards').tier, 'guard');
  assert.equal(checks.find((c) => c.id === 'client-tests').variant, undefined);
});

test('a client unit-test edit does not rerun the browser suite, an e2e edit does', () => {
  assert.ok(!ids(planChecks(['apps/client/test/play-ui.test.mjs'], { caps: CAPS, cross: noCross })).includes('client-browser'));
  assert.ok(ids(planChecks(['apps/client/test/camera.e2e.mjs'], { caps: CAPS, cross: noCross })).includes('client-browser'));
});

test('a server change reaches the browser test that drives the real server, not the work-page browser suite', () => {
  const checks = planChecks(['apps/server/src/modules/play/play.controller.ts'], { caps: CAPS, cross: noCross });
  assert.ok(ids(checks).includes('server-browser'));
  assert.ok(!ids(checks).includes('client-browser'));
  const browser = checks.find((check) => check.id === 'server-browser');
  assert.deepEqual(browser.areas, ['client', 'server'], 'an edit on either side must invalidate its recorded pass');
  assert.ok(!ids(planChecks(['docs/tickets.md'], { caps: CAPS, cross: noCross })).includes('server-browser'));
});

test('a change to test files only runs those files and the readers of other areas, not the whole suite', () => {
  const changed = ['apps/server/test/play-ingest.test.mjs', 'apps/server/test/suites/test.txt', 'scripts/preflight.mjs'];
  const checks = planChecks(changed, {
    caps: CAPS,
    cross: (workspace) => (workspace === 'server' ? ['test/preflight.test.mjs'] : []),
    ownTests: (workspace) => (workspace === 'server' ? ['test/play-ingest.test.mjs'] : null),
  });
  const server = checks.find((check) => check.id === 'server-tests');
  assert.equal(server.variant, 'cross');
  assert.deepEqual(server.files, ['test/play-ingest.test.mjs', 'test/preflight.test.mjs']);
  assert.deepEqual(server.areas, ['repo', 'server'], 'an edit to the test file itself must invalidate the recorded pass');
  assert.ok(!ids(checks).includes('server-browser'), 'a test file cannot change what the server build serves');
  assert.ok(ids(checks).includes('server-guards'), 'registration is still checked');
  assert.ok(ids(checks).includes('server-postgres'), 'a changed flow test may behave differently on PostgreSQL');
});

// ─── dependency changes ──────────────────────────────────────────────────

const lock = (extra = {}) => ({
  packages: {
    '': { devDependencies: { turbo: '^2' }, workspaces: ['apps/*'] },
    'apps/server': { dependencies: { mailer: '^1' }, devDependencies: { shared: '^1' } },
    'apps/client': { dependencies: { ui: '^1', shared: '^1' } },
    'apps/agent-manager': { dependencies: { cli: '^1' } },
    'node_modules/turbo': { version: '2.0.0', integrity: 'sha-turbo' },
    'node_modules/mailer': { version: '1.0.0', integrity: 'sha-mailer', dependencies: { parser: '^1' } },
    'node_modules/parser': { version: '1.0.0', integrity: 'sha-parser', dependencies: { deep: '^3' } },
    'node_modules/deep': { version: '3.2.2', integrity: 'sha-deep3' },
    'node_modules/ui': { version: '1.0.0', integrity: 'sha-ui', dependencies: { deep: '^9' } },
    'node_modules/ui/node_modules/deep': { version: '9.0.0', integrity: 'sha-deep9' },
    'node_modules/shared': { version: '1.0.0', integrity: 'sha-shared' },
    'node_modules/cli': { version: '1.0.0', integrity: 'sha-cli' },
    ...extra,
  },
});

test('a dependency bump reaches exactly the workspaces that install it, however deep', () => {
  const before = lock();
  // three levels below the server; the client has its own nested copy of another major
  assert.deepEqual(workspacesWithChangedDeps(before, lock({ 'node_modules/deep': { version: '4.1.2', integrity: 'sha-deep4' } })), ['server']);
  assert.deepEqual(workspacesWithChangedDeps(before, lock({ 'node_modules/ui/node_modules/deep': { version: '9.0.1', integrity: 'sha-deep901' } })), ['client']);
  assert.deepEqual(workspacesWithChangedDeps(before, lock({ 'node_modules/shared': { version: '1.0.1', integrity: 'sha-shared101' } })), ['client', 'server']);
  assert.deepEqual(workspacesWithChangedDeps(before, lock({ 'node_modules/turbo': { version: '2.0.1', integrity: 'sha-turbo201' } })), [], 'a root-only tool reaches no workspace suite');
  assert.deepEqual(workspacesWithChangedDeps(before, before), []);

  // a package that appears nested under the one that was bumped
  const added = lock({
    'node_modules/deep': { version: '4.1.2', integrity: 'sha-deep4', dependencies: { handler: '^6' } },
    'node_modules/deep/node_modules/handler': { version: '6.0.1', integrity: 'sha-handler6' },
  });
  assert.deepEqual(workspacesWithChangedDeps(before, added), ['server']);
  // and one that disappears
  const removed = lock();
  delete removed.packages['node_modules/cli'];
  assert.deepEqual(workspacesWithChangedDeps(before, removed), ['manager']);
  // same version, different tarball: still a change
  assert.deepEqual(workspacesWithChangedDeps(before, lock({ 'node_modules/cli': { version: '1.0.0', integrity: 'sha-other' } })), ['manager']);
  // a lockfile that cannot be read proves nothing
  assert.deepEqual(workspacesWithChangedDeps(null, before), ['client', 'manager', 'server']);
  assert.deepEqual(workspacesWithChangedDeps(before, {}), ['client', 'manager', 'server']);
});

test('a workspace whose dependencies changed runs its whole suite, and that pass is tied to the lockfile', () => {
  const changed = ['package.json', 'package-lock.json'];
  const untouched = planChecks(changed, { caps: CAPS, cross: noCross });
  assert.ok(!ids(untouched).includes('server-tests'), 'without the reach, only the readers of the lockfile would run');

  const checks = planChecks(changed, { caps: CAPS, cross: () => ['test/reader.test.mjs'], depsChanged: ['server'] });
  const server = checks.find((check) => check.id === 'server-tests');
  assert.equal(server.variant, undefined, 'the whole suite, not a subset');
  assert.deepEqual(server.steps.map((step) => [step.cmd, ...step.args].join(' ')), ['npm test']);
  assert.ok(ids(checks).includes('server-browser'));
  assert.ok(ids(checks).includes('server-postgres'));
  assert.equal(checks.find((check) => check.id === 'client-tests').variant, 'cross', 'the client only runs what reads the changed files');
  assert.ok(!ids(checks).includes('client-browser'));
  assert.deepEqual(relevantPaths(server, changed), changed, 'a later lockfile edit must invalidate the recorded pass');
  assert.deepEqual(relevantPaths({ id: 'server-tests', areas: ['server'] }, changed), [], 'a plain source-change pass does not depend on it');

  const client = planChecks(changed, { caps: CAPS, cross: noCross, depsChanged: ['client'] });
  assert.deepEqual(ids(client).filter((id) => id.startsWith('client') || id === 'server-browser'), ['client-guards', 'client-tests', 'client-browser', 'server-browser']);
  const manager = planChecks(changed, { caps: CAPS, cross: noCross, depsChanged: ['manager'] });
  assert.ok(ids(manager).includes('manager-tests') && ids(manager).includes('manager-other-os'));
});

test('clientGuardFiles reads the guard files out of the client pretest; none means run all of pretest', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-guards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'apps/client'), { recursive: true });
  const pkg = (pretest) => fs.writeFileSync(path.join(root, 'apps/client/package.json'), JSON.stringify({ scripts: { pretest } }));
  pkg('node --import tsx --test test/card.test.mjs test/test-registration-guard.test.mjs test/new-thing-guard.test.mjs');
  assert.deepEqual(clientGuardFiles(root), ['test/test-registration-guard.test.mjs', 'test/new-thing-guard.test.mjs']);
  pkg('node --test test/card.test.mjs');
  assert.deepEqual(clientGuardFiles(root), []);
  assert.deepEqual(clientGuardFiles(path.join(root, 'missing')), []);

  const fallback = planChecks(['apps/client/src/App.tsx'], { caps: CAPS, cross: noCross, guardFiles: () => [] });
  assert.deepEqual(fallback.find((check) => check.id === 'client-guards').steps[0].args, ['run', 'pretest', '-w', 'client']);
});

test('ownTestFiles: source, helpers and config mean the whole suite; deleted test files are not run', () => {
  const exists = (file) => file !== 'apps/server/test/removed.test.mjs';
  assert.deepEqual(
    ownTestFiles('server', ['apps/server/test/a.test.mjs', 'apps/server/test/qa-flows/b.test.mjs', 'apps/server/test/removed.test.mjs', 'apps/server/test/suites/test.txt', 'docs/x.md'], { exists }),
    ['test/a.test.mjs', 'test/qa-flows/b.test.mjs'],
  );
  assert.equal(ownTestFiles('server', ['apps/server/test/a.test.mjs', 'apps/server/src/main.ts'], { exists }), null);
  assert.equal(ownTestFiles('server', ['apps/server/test/helpers/boot.mjs'], { exists }), null);
  assert.equal(ownTestFiles('client', ['apps/client/test/a.test.mjs', 'apps/client/package.json'], { exists }), null, 'the client lists its test files in package.json');
  assert.equal(ownTestFiles('client', ['apps/client/test/setup.mjs'], { exists }), null);
  assert.deepEqual(ownTestFiles('manager', ['apps/agent-manager/test/a.test.mjs'], { exists }), ['test/a.test.mjs']);
  assert.deepEqual(ownTestFiles('manager', ['apps/server/src/main.ts'], { exists }), [], 'nothing of this workspace changed');
});

test('tests in other workspaces that read the changed files are part of the plan', () => {
  const cross = (workspace) => ({ server: ['test/i18n-guard.test.mjs'], manager: [], client: [] }[workspace]);
  const checks = planChecks(['apps/client/src/i18n/locales/ko.json'], { caps: CAPS, cross });
  const server = checks.find((check) => check.id === 'server-tests');
  assert.ok(server, 'the server test that reads client files was dropped');
  assert.equal(server.variant, 'cross');
  assert.deepEqual(server.files, ['test/i18n-guard.test.mjs']);
  assert.ok(server.steps.some((step) => step.args.includes('test/i18n-guard.test.mjs')));
  assert.ok(!ids(checks).includes('manager-tests'), 'a workspace with no reader of the change needs no run');
});

test('what cannot run here is still in the plan, named, with the reason', () => {
  const bare = { browser: false, postgres: false, platform: 'linux' };
  const checks = planChecks(['apps/server/src/main.ts', 'apps/client/src/App.tsx', 'apps/agent-manager/src/main.ts'], { caps: bare, cross: noCross });
  const unavailable = Object.fromEntries(checks.filter((check) => check.unavailable).map((check) => [check.id, check.unavailable]));
  assert.deepEqual(Object.keys(unavailable).sort(), ['client-browser', 'manager-other-os', 'server-browser', 'server-postgres']);
  assert.match(unavailable['manager-other-os'], /Windows/);
  assert.match(unavailable['server-postgres'], /PREFLIGHT_PG_URL/);

  const onWindows = planChecks(['apps/agent-manager/src/main.ts'], { caps: { ...bare, platform: 'win32' }, cross: noCross });
  assert.match(onWindows.find((check) => check.id === 'manager-other-os').unavailable, /Linux/);
});

test('a workflow or script change runs the repo guards and the server tests that read them', () => {
  const cross = (workspace) => (workspace === 'server' ? ['test/cron-coverage-guard.test.mjs'] : []);
  const checks = planChecks(['.github/workflows/ci.yml'], { caps: CAPS, cross });
  assert.deepEqual(ids(checks), ['repo-guards', 'release-scripts', 'server-guards', 'server-tests']);
  assert.ok(!ids(checks).includes('advisories'), 'no dependency file changed');
  assert.ok(ids(planChecks(['package-lock.json'], { caps: CAPS, cross: noCross })).includes('advisories'));
});

test('crossTestFiles: finds readers by area, and docs readers by the changed file', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write('apps/server/test/reads-client.test.mjs', "readFileSync('../../apps/client/src/x.ts')");
  write('apps/server/test/qa-flows/reads-doc.test.mjs', "const doc = read('docs/play-analytics.md');");
  write('apps/server/test/mentions-docs.test.mjs', '// see docs/tickets.md for the contract');
  write('apps/server/test/scans-docs.test.mjs', "for (const f of fs.readdirSync(path.join(ROOT, 'docs'))) {}");
  write('apps/server/test/plain.test.mjs', 'assert.equal(1, 1)');
  write('apps/server/test/helpers/not-a-test.mjs', "'apps/client'");

  assert.deepEqual(crossTestFiles('server', ['apps/client/src/x.ts'], { root }), ['test/reads-client.test.mjs']);
  assert.deepEqual(
    crossTestFiles('server', ['docs/play-analytics.md'], { root }),
    ['test/qa-flows/reads-doc.test.mjs', 'test/scans-docs.test.mjs'],
    'a test that only mentions another doc in a comment must not be pulled in; one that lists the directory must',
  );
  assert.deepEqual(crossTestFiles('server', ['apps/server/src/main.ts'], { root }), [], 'own-area changes run the whole suite instead');

  // The hook only counts test files that are in the pushed commit: a test another
  // session has not committed yet must not change what this push needs.
  write('apps/server/test/someone-elses-untracked.test.mjs', "readFileSync('../../apps/client/src/y.ts')");
  const inPush = new Set(['apps/server/test/reads-client.test.mjs']);
  assert.deepEqual(crossTestFiles('server', ['apps/client/src/x.ts'], { root, only: (file) => inPush.has(file) }), ['test/reads-client.test.mjs']);
  assert.equal(crossTestFiles('server', ['apps/client/src/x.ts'], { root }).length, 2, 'a run in the working tree still includes it');
});

// ─── recorded passes ─────────────────────────────────────────────────────

const clientCheck = { id: 'client-tests', tier: 'full', areas: ['client'] };
const stamp = (overrides = {}) => ({ check: 'client-tests', variant: 'full', files: [], passed: true, inputs: { 'apps/client/a.ts': 'blob1' }, ...overrides });

test('a recorded pass counts only for the exact content it judged', () => {
  const changed = ['apps/client/a.ts', 'docs/x.md'];
  assert.deepEqual(relevantPaths(clientCheck, changed), ['apps/client/a.ts'], 'a docs edit does not invalidate a client pass');
  assert.equal(stampCovers(stamp(), clientCheck, changed, () => 'blob1'), true);
  assert.equal(stampCovers(stamp(), clientCheck, changed, () => 'blob2'), false, 'the file was edited after the pass');
  assert.equal(stampCovers(stamp({ inputs: {} }), clientCheck, changed, () => 'blob1'), false, 'the pass never saw this file');
  assert.equal(stampCovers(stamp({ passed: false }), clientCheck, changed, () => 'blob1'), false);
  assert.equal(stampCovers(stamp({ check: 'server-tests' }), clientCheck, changed, () => 'blob1'), false);
  assert.equal(stampCovers(null, clientCheck, changed, () => 'blob1'), false);
  // A deleted file is content too.
  assert.equal(stampCovers(stamp({ inputs: { 'apps/client/a.ts': 'deleted' } }), clientCheck, ['apps/client/a.ts'], () => 'deleted'), true);

  // A shared checkout: the suite ran while another session's uncommitted edit sat
  // in the same file. What was committed at that moment is what is pushed.
  const shared = stamp({ inputs: { 'apps/client/a.ts': 'worktree-blob' }, head: { 'apps/client/a.ts': 'blob1' } });
  assert.equal(stampCovers(shared, clientCheck, changed, () => 'blob1'), true);
  assert.equal(stampCovers(shared, clientCheck, changed, () => 'blob2'), false, 'committed again after the pass');
  assert.equal(stampCovers(shared, clientCheck, changed, () => undefined), false, 'a file the push does not carry proves nothing');
});

test('a whole-suite pass covers a subset requirement, never the other way round', () => {
  const subset = { id: 'server-tests', tier: 'full', variant: 'cross', areas: ['client'], files: ['test/a.test.mjs', 'test/b.test.mjs'] };
  const whole = { id: 'server-tests', tier: 'full', areas: ['server'] };
  const inputs = { 'apps/client/a.ts': 'blob1', 'apps/server/s.ts': 'blob1' };
  const blobOf = () => 'blob1';
  assert.equal(stampCovers({ check: 'server-tests', variant: 'full', passed: true, inputs }, subset, ['apps/client/a.ts'], blobOf), true);
  assert.equal(stampCovers({ check: 'server-tests', variant: 'cross', files: ['test/a.test.mjs', 'test/b.test.mjs'], passed: true, inputs }, whole, ['apps/server/s.ts'], blobOf), false);
  assert.equal(stampCovers({ check: 'server-tests', variant: 'cross', files: ['test/a.test.mjs'], passed: true, inputs }, subset, ['apps/client/a.ts'], blobOf), false, 'one required file never ran');
  assert.equal(stampCovers({ check: 'server-tests', variant: 'cross', files: ['test/b.test.mjs', 'test/a.test.mjs', 'test/c.test.mjs'], passed: true, inputs }, subset, ['apps/client/a.ts'], blobOf), true);
});

test('evaluatePush: guards are not its business; suites are missing, covered, or left to CI', () => {
  const checks = [
    { id: 'client-guards', tier: 'guard', areas: ['client'] },
    clientCheck,
    { id: 'client-browser', tier: 'full', areas: ['client'], unavailable: 'no browser' },
    { id: 'server-tests', tier: 'full', variant: 'cross', areas: ['client'], files: ['test/a.test.mjs'] },
  ];
  const changed = ['apps/client/a.ts'];
  const verdict = evaluatePush({ checks, changed, stamps: [stamp()], blobOf: () => 'blob1' });
  assert.deepEqual(ids(verdict.covered), ['client-tests']);
  assert.deepEqual(ids(verdict.missing), ['server-tests']);
  assert.deepEqual(ids(verdict.ciOnly), ['client-browser']);

  const afterEdit = evaluatePush({ checks, changed, stamps: [stamp()], blobOf: () => 'blob2' });
  assert.deepEqual(ids(afterEdit.missing), ['client-tests', 'server-tests'], 'an edit after the pass must bring the check back');
});

// ─── small parsers ───────────────────────────────────────────────────────

test('parsePushLines reads what git feeds a pre-push hook', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  assert.deepEqual(parsePushLines(`refs/heads/main ${a} refs/heads/main ${b}\n\n`), [
    { localRef: 'refs/heads/main', localSha: a, remoteRef: 'refs/heads/main', remoteSha: b },
  ]);
  assert.deepEqual(parsePushLines(''), []);
  assert.deepEqual(parsePushLines('garbage line'), []);
});

test('extractFailures pulls the failing tests out of a long run', () => {
  const output = [
    '✔ renders the list (3ms)',
    '✖ shows the empty state (12ms)',
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    'not ok 4 - test/play-ui.test.mjs',
    '  ok 5 - fine',
    'ℹ fail 2',
  ].join('\n');
  const picked = extractFailures(output);
  assert.ok(picked.some((line) => line.includes('shows the empty state')));
  assert.ok(picked.some((line) => line.includes('not ok 4')));
  assert.ok(picked.some((line) => line.includes('AssertionError')));
  assert.ok(!picked.some((line) => line.includes('renders the list')));
  assert.deepEqual(extractFailures(''), []);
});

test('checkEnv gives a check what CI has: no session identity, its own temp directory', () => {
  const env = checkEnv(
    { PATH: '/bin', AWB_SESSION_ID: 's', AWB_SESSION_CLI: 'claude', AWB_MANAGER_ID: 'm', AWB_API_KEY: 'k', AWB_URL: 'http://x', TMPDIR: '/tmp' },
    { tmp: '/scratch/run', managerHome: '/scratch/run/home' },
  );
  for (const name of ['AWB_SESSION_ID', 'AWB_SESSION_CLI', 'AWB_MANAGER_ID', 'AWB_API_KEY', 'AWB_URL']) assert.equal(env[name], undefined, name);
  assert.equal(env.TMPDIR, '/scratch/run');
  assert.equal(env.AWB_AGENT_MANAGER_HOME, '/scratch/run/home');
  assert.equal(env.PATH, '/bin');
  assert.equal(env.DB_TYPE, undefined, 'postgres settings are added only to the postgres step');
});

test('a check that makes a repository of its own leaves the one that is being pushed alone', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-preflight-git-'));
  const git = (cwd, args, env = process.env) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const plain = checkEnv(process.env, { tmp, managerHome: tmp });
  try {
    const main = path.join(tmp, 'main'), linked = path.join(tmp, 'linked'), own = path.join(tmp, 'own');
    for (const dir of [main, own]) fs.mkdirSync(dir);
    git(main, ['init', '-q'], plain);
    git(main, ['-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', 'first'], plain);
    git(main, ['worktree', 'add', '-q', '--detach', linked], plain);
    const before = [fs.readFileSync(path.join(main, '.git/config'), 'utf8'), git(linked, ['rev-parse', 'HEAD'], plain)];
    // What git gives the hooks of a linked worktree.
    const gitDir = git(linked, ['rev-parse', '--absolute-git-dir'], plain);
    const env = checkEnv({ ...process.env, GIT_DIR: gitDir, GIT_INDEX_FILE: path.join(gitDir, 'index'), GIT_PREFIX: '', GIT_CONFIG_COUNT: '0' }, { tmp, managerHome: tmp });
    git(own, ['init', '-q'], env);
    git(own, ['config', 'user.name', 'Test'], env);
    git(own, ['-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'of the check'], env);
    assert.deepEqual([fs.readFileSync(path.join(main, '.git/config'), 'utf8'), git(linked, ['rev-parse', 'HEAD'], plain)], before);
    assert.equal(git(own, ['log', '--format=%s'], plain), 'of the check');
    assert.equal(env.GIT_CONFIG_COUNT, '0', 'the settings a session hands to git stay: it reads the remote with them');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a temporary folder below which a browser cannot open its socket is told apart', () => {
  // Tried with Chromium: a browser starts with a TMPDIR of 62 characters and not with 63.
  const below = tmp => `${tmp}/awb-site-browser-XXXXXX`;
  const longest = '/'.padEnd(62 - below('').length, 'x');
  assert.equal(below(longest).length, 62);
  assert.equal(tmpTooLongForBrowser(longest), false);
  assert.equal(tmpTooLongForBrowser(longest + 'x'), true);
});

test('a suite lock left by a process that is gone, or by a previous boot, does not block the next run', () => {
  const alive = (pid) => pid === 4242;
  assert.equal(lockHolderAlive({ pid: 4242, boot: 'boot-a' }, { boot: 'boot-a', alive }), true);
  assert.equal(lockHolderAlive({ pid: 1, boot: 'boot-a' }, { boot: 'boot-a', alive }), false, 'the process exited');
  assert.equal(lockHolderAlive({ pid: 4242, boot: 'boot-a' }, { boot: 'boot-b', alive }), false, 'after a reboot the pid belongs to something else');
  assert.equal(lockHolderAlive({ pid: 4242 }, { boot: 'boot-b', alive }), true, 'no boot id recorded (not Linux): the pid decides');
  assert.equal(lockHolderAlive(null, { boot: 'boot-a', alive }), false);
  assert.equal(lockHolderAlive({ pid: 'x' }, { boot: 'boot-a', alive }), false);
});

test('postgresEnv reads PREFLIGHT_PG_URL and refuses anything that is not a database URL', () => {
  assert.deepEqual(postgresEnv('postgres://u:p%40ss@db.example.test:6543/scratch'), {
    DB_TYPE: 'postgres', DB_HOST: 'db.example.test', DB_PORT: '6543', DB_USER: 'u', DB_PASS: 'p@ss', DB_NAME: 'scratch',
    NODE_ENV: 'test', MCP_DEV_MODE: 'true', AGENT_DEV_MODE: 'true',
  });
  assert.equal(postgresEnv('postgres://u:p@host/db').DB_PORT, '5432');
  assert.equal(postgresEnv(''), null);
  assert.equal(postgresEnv('mysql://u:p@host/db'), null);
  assert.equal(postgresEnv('postgres://u:p@host/'), null, 'no database name');
  assert.equal(postgresEnv('not a url'), null);
});

// ─── hook installation ───────────────────────────────────────────────────

test('the hook installer leaves CI, non-repositories and existing choices alone', () => {
  const base = { ci: false, insideWorkTree: true, currentHooksPath: '', stranded: [] };
  assert.equal(decideInstall(base).action, 'install');
  assert.equal(decideInstall({ ...base, ci: true }).action, 'skip');
  assert.equal(decideInstall({ ...base, insideWorkTree: false }).action, 'skip');
  assert.equal(decideInstall({ ...base, currentHooksPath: '.githooks' }).action, 'none');
  assert.equal(decideInstall({ ...base, currentHooksPath: '.husky' }).action, 'skip');
  const blocked = decideInstall({ ...base, stranded: ['pre-commit'] });
  assert.equal(blocked.action, 'skip');
  assert.match(blocked.reason, /pre-commit/);
});

test('the root prepare script cannot fail an install, even where the script is not there', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-prepare-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  // An image build copies package.json before the sources and runs the install there.
  const result = spawnSync(pkg.scripts.prepare, { shell: true, cwd: empty, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
});

test('strandedHooks: samples and the pre-push hook (which .githooks calls) do not block installation', () => {
  assert.deepEqual(strandedHooks(['pre-push', 'pre-commit.sample', 'commit-msg', 'post-merge']), ['commit-msg', 'post-merge']);
  assert.deepEqual(strandedHooks(['commit-msg'], { isExecutable: () => false }), []);
  assert.deepEqual(strandedHooks([]), []);
});

test('.githooks/pre-push exists, is executable, runs the hook mode and keeps a previous hook running', () => {
  const file = path.join(REPO_ROOT, '.githooks/pre-push');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /scripts\/preflight\.mjs" --hook/);
  assert.match(text, /hooks\/pre-push/);
  if (process.platform !== 'win32') assert.ok((fs.statSync(file).mode & 0o111) !== 0, '.githooks/pre-push lost its executable bit');
});

test('a host on another Node major than CI is told so, and how to run on CI\'s version', () => {
  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const ciMajors = [...new Set([...workflow.matchAll(/^\s*node-version:\s*['"]?(\d+)/gm)].map((match) => match[1]))];
  assert.equal(ciMajors.length, 1, `ci.yml jobs run on Node ${ciMajors.join(', ')} — the note names one version to switch to`);
  assert.equal(nodeVersionNote(workflow, `${ciMajors[0]}.9.1`), null);
  const note = nodeVersionNote(workflow, `${Number(ciMajors[0]) + 2}.14.1`);
  assert.match(note, new RegExp(`CI runs Node ${ciMajors[0]}\\.`));
  assert.match(note, new RegExp(`put a Node ${ciMajors[0]} first in PATH`));
  assert.equal(nodeVersionNote('jobs: {}', '24.0.0'), null, 'a workflow that names no version gives nothing to compare');
});

test('the browser test that fetches this repository is pointed at a commit the remote already has', () => {
  // Before a push HEAD is not on the remote; the test would ask for it and be refused.
  const checks = planChecks(['apps/server/src/app.module.ts'], { caps: { browser: true, postgres: false } });
  const browser = checks.find((check) => check.id === 'server-browser');
  assert.ok(browser, 'a server source change runs the browser test against the real server');
  assert.deepEqual(browser.steps.map((one) => Boolean(one.remoteRef)), [false, true], 'only the test step needs the remote ref, not the build');

  assert.deepEqual(remoteRefEnv({ A: '1' }, 'abc123'), { A: '1', GITHUB_REF_NAME: 'abc123' });
  const inCi = { GITHUB_REF_NAME: 'main' };
  assert.equal(remoteRefEnv(inCi, 'abc123'), inCi, 'CI names the ref itself');
  const inPr = { GITHUB_HEAD_REF: 'feature' };
  assert.equal(remoteRefEnv(inPr, 'abc123'), inPr);
  const plain = { A: '1' };
  assert.equal(remoteRefEnv(plain, ''), plain, 'no known pushed commit: leave the test to its own default');
});
