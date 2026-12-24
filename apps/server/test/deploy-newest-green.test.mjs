/**
 * Scenario tests for scripts/deploy-newest-green.sh — the script a deploy host
 * runs to move production to the newest commit whose own CI run passed.
 *
 * Nothing here touches a real service or GitHub. Each test builds a throwaway
 * world: a bare `origin`, a `dev` clone that pushes to it, a deploy checkout, a
 * stub of the two GitHub endpoints the gate reads, and stand-ins for build,
 * restart and health that write what they did to files.
 *
 * What must hold in every scenario: the deploy checkout and the "running"
 * marker only ever move to a commit with a passing run of the required workflow
 * on that exact sha, and `deployed <sha>` is written only for a commit that
 * was built, restarted and answered.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = join(ROOT, 'scripts/deploy-newest-green.sh');

const has = (bin) => spawnSync('bash', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0;
const SKIP = process.platform === 'win32' || !has('flock') || !has('git')
  ? 'needs bash, git and flock (the deploy host is Linux)'
  : false;

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, env: { ...GIT_ENV, HOME: cwd }, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** The two endpoints ci-revision-gate.mjs reads, answered from memory. */
async function startStub(t) {
  const runs = new Map();
  const jobs = new Map();
  const state = { down: false, calls: 0, nextId: 1000 };
  const server = createServer((req, res) => {
    state.calls += 1;
    const url = new URL(req.url, 'http://stub');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (state.down) return send(500, {});
    if (url.pathname === '/repos/example/app/actions/runs') {
      return send(200, { workflow_runs: runs.get(url.searchParams.get('head_sha')) || [] });
    }
    const match = url.pathname.match(/^\/repos\/example\/app\/actions\/runs\/(\d+)\/jobs$/);
    if (match) return send(200, { jobs: jobs.get(Number(match[1])) || [] });
    return send(404, {});
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));

  /** Replace what CI says about a commit. */
  function setCi(sha, verdict, { event = 'push', path = '.github/workflows/ci.yml', failedJob = 'server tests' } = {}) {
    const id = state.nextId++;
    const completed = verdict !== 'running';
    runs.set(sha, [{
      id,
      head_sha: sha,
      path,
      event,
      status: completed ? 'completed' : 'in_progress',
      conclusion: completed ? verdict : null,
      html_url: `https://ci.example.invalid/runs/${id}`,
      created_at: new Date(1_700_000_000_000 + id * 1000).toISOString(),
      run_attempt: 1,
    }]);
    if (verdict === 'failure') {
      jobs.set(id, [{ name: failedJob, status: 'completed', conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }]);
    }
    return id;
  }
  return { url: `http://127.0.0.1:${server.address().port}`, setCi, runs, state };
}

/**
 * origin + dev + deploy checkout, with `c0` already "deployed": built on disk
 * and recorded as the running build.
 */
async function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-newest-green-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  const dev = join(dir, 'dev');
  const tree = join(dir, 'tree');
  const data = join(dir, 'data');
  mkdirSync(data);

  git(dir, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(dir, 'init', '--quiet', '-b', 'main', dev);
  git(dev, 'remote', 'add', 'origin', origin);

  const w = { dir, origin, dev, tree, data, stub: await startStub(t) };

  /** Commit in dev (optionally adding or removing files) and return the sha. */
  w.commit = (name, { add = [], remove = [] } = {}) => {
    writeFileSync(join(dev, 'app.txt'), `${name}\n`);
    for (const file of add) writeFileSync(join(dev, file), `${name}\n`);
    for (const file of remove) git(dev, 'rm', '--quiet', file);
    git(dev, 'add', '-A');
    git(dev, 'commit', '--quiet', '-m', name);
    return git(dev, 'rev-parse', 'HEAD');
  };
  w.push = (...flags) => git(dev, 'push', '--quiet', ...flags, 'origin', 'main');

  const c0 = w.commit('c0');
  w.push();
  git(dir, 'clone', '--quiet', origin, tree);
  git(tree, 'checkout', '--quiet', '--detach', 'origin/main');
  mkdirSync(join(tree, 'dist'));
  writeFileSync(join(tree, 'dist/built.txt'), `${c0}\n`);
  writeFileSync(join(data, 'running.txt'), `${c0}\n`);
  w.c0 = c0;

  // Stand-in for `npm run build`: fails for a commit carrying BREAK_BUILD,
  // otherwise records which commit it built. It also records whether it could
  // see a GitHub token (it must not), and runs a one-shot hook so a test can
  // make something happen in the middle of a build.
  const build = join(dir, 'build.sh');
  writeFileSync(build, `#!/usr/bin/env bash
echo "$(git rev-parse HEAD)" >> '${data}/builds'
echo "\${GITHUB_TOKEN:-none}\${GH_TOKEN:-}" > '${data}/token-seen-by-build'
if [ -f '${dir}/during-build.sh' ]; then mv '${dir}/during-build.sh' '${dir}/during-build.ran'; bash '${dir}/during-build.ran'; fi
if [ -f BREAK_BUILD ]; then echo "build exploded"; exit 1; fi
mkdir -p dist && git rev-parse HEAD > dist/built.txt
`);
  chmodSync(build, 0o755);

  w.env = {
    ...GIT_ENV,
    HOME: dir,
    GITHUB_TOKEN: 'stub-token',
    GITHUB_REPOSITORY: 'example/app',
    CI_GATE_API_BASE: w.stub.url,
    DEPLOY_TREE: tree,
    DEPLOY_DATA_DIR: data,
    DEPLOY_INSTALL_CMD: 'true',
    DEPLOY_BUILD_CMD: build,
    DEPLOY_BUILT_FILES: 'dist/built.txt',
    DEPLOY_RESTART_CMD: `cp dist/built.txt '${data}/running.txt' && echo restart >> '${data}/restarts'`,
    DEPLOY_ACTIVE_CMD: `test -f '${data}/running.txt' && ! test -f '${data}/service-down'`,
    DEPLOY_HEALTH_CMD: `test "$(cat '${data}/running.txt')" = "$(git rev-parse HEAD)" && ! test -f UNHEALTHY`,
    DEPLOY_HEALTH_TRIES: '2',
    DEPLOY_HEALTH_SLEEP: '0',
    DEPLOY_LOCK_WAIT: '30',
  };

  /** Start the deploy script; resolves with its exit code and output. */
  w.run = (...args) => new Promise((done) => {
    execFile('bash', [SCRIPT, ...args], { env: w.env, encoding: 'utf8' }, (error, stdout, stderr) => {
      done({ code: error ? error.code : 0, stdout, stderr });
    });
  });

  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  w.head = () => git(tree, 'rev-parse', 'HEAD');
  w.running = () => read(join(data, 'running.txt')).trim();
  w.builtOnDisk = () => read(join(tree, 'dist/built.txt')).trim();
  w.log = () => read(join(data, 'deploy.log'));
  w.logLines = () => w.log().split('\n').filter(Boolean).length;
  w.builds = () => read(join(data, 'builds')).split('\n').filter(Boolean);
  w.restarts = () => read(join(data, 'restarts')).split('\n').filter(Boolean).length;
  w.status = () => JSON.parse(read(join(data, 'deploy-status.json')) || '{}');
  w.deployedInLog = (sha) => w.log().includes(`deployed ${sha}`);
  /** Production is exactly on `sha`: checked out, built, running. */
  w.assertProductionOn = (sha, message = '') => {
    assert.equal(w.head(), sha, `deploy checkout ${message}`);
    assert.equal(w.builtOnDisk(), sha, `build on disk ${message}`);
    assert.equal(w.running(), sha, `running build ${message}`);
  };
  return w;
}

test('deploys the tip once its own CI run passed, and records it', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'success');

  const result = await w.run();
  assert.equal(result.code, 0, result.stdout + result.stderr);
  w.assertProductionOn(c1);
  assert.ok(w.deployedInLog(c1));
  const status = w.status();
  assert.equal(status.deployed.sha, c1);
  assert.equal(status.deployed.ci, 'passed');
  assert.match(status.deployed.detail, /ci\.example\.invalid\/runs\//);
  assert.equal(status.tip.state, 'deployed');
  assert.equal(readFileSync(join(w.data, 'token-seen-by-build'), 'utf8').trim(), 'none', 'the build must not see the GitHub token');

  // Nothing new: a second start touches nothing.
  const again = await w.run('--auto');
  assert.equal(again.code, 0);
  assert.equal(w.builds().length, 1);
  assert.equal(w.restarts(), 1);
});

test('does nothing while CI is still running, then deploys when the same run passes', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'running');

  const waiting = await w.run();
  assert.equal(waiting.code, 0);
  w.assertProductionOn(w.c0, 'must not move while CI runs');
  assert.match(w.log(), /waiting: CI has not finished/);
  assert.ok(!w.deployedInLog(c1));
  assert.equal(w.status().tip.state, 'pending');

  // A timer tick during the same wait adds no log line.
  const lines = w.logLines();
  assert.equal((await w.run('--auto')).code, 0);
  assert.equal(w.logLines(), lines);

  w.stub.setCi(c1, 'success');
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(c1);
  assert.ok(w.deployedInLog(c1));
});

test('a failed tip is never deployed; a re-run that passes is picked up by the next start', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'failure', { failedJob: 'client unit tests' });

  const manual = await w.run();
  assert.equal(manual.code, 3, 'a person is told the tip was not deployed');
  w.assertProductionOn(w.c0);
  assert.match(w.log(), /NOT deployed: CI did not pass for .*client unit tests/);
  assert.ok(!w.deployedInLog(c1));
  assert.equal(w.status().tip.state, 'failure');
  assert.equal(w.status().deployed, undefined, 'nothing is recorded as deployed');

  const timer = await w.run('--auto');
  assert.equal(timer.code, 0, 'a timer tick is not a failed unit');
  assert.equal(w.builds().length, 0);

  w.stub.setCi(c1, 'success'); // the failed run was re-run and passed
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(c1);
  assert.ok(w.deployedInLog(c1));
});

test('a red tip does not hold back the green commit below it, and does not borrow its verdict', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  const c2 = w.commit('c2');
  w.push();
  w.stub.setCi(c1, 'success');
  w.stub.setCi(c2, 'failure');

  const result = await w.run();
  assert.equal(result.code, 3, 'the tip is still not deployed');
  w.assertProductionOn(c1);
  assert.ok(w.deployedInLog(c1));
  assert.ok(!w.deployedInLog(c2));
  assert.match(w.log(), new RegExp(`tip ${c2} is not deployable`));
  assert.equal(w.status().deployed.sha, c1);
  assert.equal(w.status().tip.sha, c2);
  assert.equal(w.status().tip.state, 'failure');
});

test('commits pushed together: only the one with its own run counts', { skip: SKIP }, async (t) => {
  const w = await world(t);
  w.commit('c1'); // pushed in the same push as c2 — GitHub starts no run for it
  const c2 = w.commit('c2');
  w.push();
  w.stub.setCi(c2, 'success');

  assert.equal((await w.run()).code, 0);
  w.assertProductionOn(c2);
});

test('a scheduled run, or a run of another workflow, is not a verdict', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'success', { event: 'schedule' });
  assert.equal((await w.run()).code, 0);
  w.assertProductionOn(w.c0, 'a scheduled audit passing says nothing about the commit');

  w.stub.setCi(c1, 'success', { path: '.github/workflows/publish.yml' });
  assert.equal((await w.run()).code, 0);
  w.assertProductionOn(w.c0, 'another workflow passing says nothing about the commit');
  assert.match(w.log(), /waiting: CI has not finished/);

  // No run ever appears: after the grace period it is reported, not waited on forever.
  const stateFile = join(w.data, 'deploy-gate-state.json');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  state.first_seen[c1] = new Date(Date.now() - 3_600_000).toISOString();
  writeFileSync(stateFile, JSON.stringify(state));
  const late = await w.run();
  assert.equal(late.code, 3);
  assert.match(w.log(), /NOT deployed: CI did not pass for .*\(missing\)/);
  w.assertProductionOn(w.c0);
});

test('when the verdict cannot be read, nothing is deployed', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'success');
  w.stub.state.down = true;

  const manual = await w.run();
  assert.equal(manual.code, 1);
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(w.c0);
  assert.match(w.log(), /NOT deployed: the CI verdict could not be read/);

  w.stub.state.down = false;
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(c1);
});

test('a build that fails leaves production on the previous build and is not retried by a timer', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const bad = w.commit('bad', { add: ['BREAK_BUILD'] });
  w.push();
  w.stub.setCi(bad, 'success'); // CI passed, but the build fails on this host

  const first = await w.run('--auto');
  assert.equal(first.code, 1);
  w.assertProductionOn(w.c0, 'after a failed build');
  assert.match(w.log(), /DEPLOY FAILED: build failed/);
  assert.match(w.log(), /previous build restored/);
  assert.ok(!w.deployedInLog(bad));
  assert.equal(w.restarts(), 0, 'the running service is not restarted');

  const builds = w.builds().length;
  assert.equal((await w.run('--auto')).code, 0);
  assert.equal((await w.run('--auto')).code, 0);
  assert.equal(w.builds().length, builds, 'a timer does not rebuild a commit that already failed here');
  assert.equal((w.log().match(/a timer does not retry it/g) || []).length, 1, 'and says so once');

  const byHand = await w.run();
  assert.equal(byHand.code, 1, 'a person can retry, and gets the failure');
  assert.ok(w.builds().length > builds);
  w.assertProductionOn(w.c0);

  const fixed = w.commit('fixed', { remove: ['BREAK_BUILD'] });
  w.push();
  w.stub.setCi(fixed, 'success');
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(fixed);
  assert.ok(w.deployedInLog(fixed));
});

test('a service that never answers is not recorded as deployed', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const sick = w.commit('sick', { add: ['UNHEALTHY'] });
  w.push();
  w.stub.setCi(sick, 'success');

  const result = await w.run('--auto');
  assert.equal(result.code, 1);
  assert.match(w.log(), /HEALTH CHECK FAILED/);
  assert.match(w.log(), new RegExp(`${sick} is NOT recorded as deployed`));
  assert.ok(!w.deployedInLog(sick));
  assert.equal(w.status().deployed, undefined);
  assert.equal(w.status().tip.state, 'unhealthy');

  const restarts = w.restarts();
  assert.equal((await w.run('--auto')).code, 0);
  assert.equal(w.restarts(), restarts, 'a timer does not restart it again');

  const fixed = w.commit('fixed', { remove: ['UNHEALTHY'] });
  w.push();
  w.stub.setCi(fixed, 'success');
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(fixed);
});

test('a push that lands during a build is deployed by the same run', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  const c2 = w.commit('c2'); // exists in dev only until c1 is being built
  w.stub.setCi(c1, 'success');
  w.stub.setCi(c2, 'success');
  writeFileSync(join(w.dir, 'during-build.sh'), `GIT_CONFIG_GLOBAL=/dev/null git -C '${w.dev}' push --quiet origin main\n`);

  assert.equal((await w.run('--auto')).code, 0);
  assert.deepEqual(w.builds(), [c1, c2]);
  w.assertProductionOn(c2);
  assert.ok(w.log().indexOf(`deployed ${c1}`) < w.log().indexOf(`deployed ${c2}`));
});

test('two starts at once: one deploy, the timer tick leaves, the person waits', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'success');
  writeFileSync(join(w.dir, 'during-build.sh'), 'sleep 2\n');

  const first = w.run();
  for (let i = 0; i < 100 && w.builds().length === 0; i += 1) await new Promise((done) => setTimeout(done, 50));
  assert.equal(w.builds().length, 1, 'the first deploy is inside its build');

  const started = Date.now();
  const tick = await w.run('--auto');
  assert.equal(tick.code, 0);
  assert.ok(Date.now() - started < 1500, 'a timer tick does not wait for the lock');

  const person = w.run();
  const [a, b] = await Promise.all([first, person]);
  assert.equal(a.code, 0);
  assert.equal(b.code, 0);
  assert.deepEqual(w.builds(), [c1], 'built once');
  assert.equal(w.restarts(), 1, 'restarted once');
  assert.match(w.log(), /deploy skipped \(already at/);
  w.assertProductionOn(c1);
});

test('rewritten history is refused; --override-ci deploys it and says it is not CI-verified', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'success');
  assert.equal((await w.run()).code, 0);

  git(w.dev, 'reset', '--quiet', '--hard', w.c0);
  const other = w.commit('other-history');
  w.push('--force');
  w.stub.setCi(other, 'success');

  const refused = await w.run();
  assert.equal(refused.code, 1);
  assert.match(w.log(), /does not contain the deployed commit/);
  w.assertProductionOn(c1);
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(c1);

  assert.equal((await w.run('--override-ci')).code, 2, 'an override needs a reason');
  assert.equal((await w.run('--override-ci', 'why', '--auto')).code, 2, 'a timer cannot override');
  w.assertProductionOn(c1);

  const forced = await w.run('--override-ci', 'history rewritten on purpose');
  assert.equal(forced.code, 0, forced.stdout + forced.stderr);
  w.assertProductionOn(other);
  assert.match(w.log(), /CI GATE OVERRIDDEN by hand: history rewritten on purpose/);
  assert.match(w.log(), /deployed WITHOUT a CI verdict/);
  assert.equal(w.status().deployed.ci, 'override');
});

test('an override deploys a commit CI rejected, and never calls it verified', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'failure');
  assert.equal((await w.run()).code, 3);
  w.assertProductionOn(w.c0);

  assert.equal((await w.run('--override-ci', 'CI runner outage')).code, 0);
  w.assertProductionOn(c1);
  assert.equal(w.status().deployed.ci, 'override');
  assert.doesNotMatch(w.status().deployed.detail, /CI passed/);
});

test('a pause file stops every deploy until it is removed', { skip: SKIP }, async (t) => {
  const w = await world(t);
  const c1 = w.commit('c1');
  w.push();
  w.stub.setCi(c1, 'success');
  writeFileSync(join(w.data, 'deploy-paused'), 'database maintenance\n');

  assert.equal((await w.run('--auto')).code, 0);
  assert.equal((await w.run()).code, 3);
  w.assertProductionOn(w.c0);
  assert.match(w.log(), /deploys are paused .*database maintenance/);

  rmSync(join(w.data, 'deploy-paused'));
  assert.equal((await w.run('--auto')).code, 0);
  w.assertProductionOn(c1);
});

test('a timer does not restart a service that is down on the deployed commit; a person can, if that commit is green', { skip: SKIP }, async (t) => {
  const w = await world(t);
  writeFileSync(join(w.data, 'service-down'), '');

  assert.equal((await w.run('--auto')).code, 0);
  assert.equal(w.restarts(), 0);
  assert.match(w.log(), /a timer leaves that alone/);

  const noVerdict = await w.run();
  assert.equal(noVerdict.code, 3, 'being checked out is not a verdict');
  assert.equal(w.restarts(), 0);

  w.stub.setCi(w.c0, 'success');
  assert.equal((await w.run()).code, 0);
  assert.equal(w.restarts(), 1);
  assert.ok(w.deployedInLog(w.c0));
});
