// scripts/ci-revision-gate.mjs decides whether a revision may be deployed or
// published. A wrong "success" ships a tree CI rejected, so every way a run can
// fail to be a pass for THIS commit is pinned here: another commit's run, the
// scheduled audit, another workflow, a cancelled run, a lookup that failed.
//
// No app boot, no network: GitHub is a stub and the deploy selection runs
// against a throwaway git repository.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EXIT,
  REQUIRED_WORKFLOW_PATH,
  classifyRuns,
  describeVerdict,
  failedJobsOf,
  main,
  selectDeployTarget,
  selectForDeploy,
  verdictFor,
  waitForVerdict,
} from '../../../scripts/ci-revision-gate.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function run(overrides = {}) {
  return {
    id: 100,
    head_sha: SHA,
    path: REQUIRED_WORKFLOW_PATH,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
    html_url: 'https://example.test/runs/100',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

test('a completed successful push run on the same commit is the only pass', () => {
  assert.equal(classifyRuns([run()], { sha: SHA }).state, 'success');
  assert.equal(classifyRuns([run({ event: 'workflow_dispatch' })], { sha: SHA }).state, 'success');
});

test('runs that say nothing about this revision never count', () => {
  const cases = {
    'another commit': run({ head_sha: OTHER }),
    'the scheduled audit': run({ event: 'schedule' }),
    'a reusable-workflow call': run({ event: 'workflow_call' }),
    'a pull request run': run({ event: 'pull_request' }),
    'another workflow': run({ path: '.github/workflows/publish-agent-manager.yml' }),
  };
  for (const [label, entry] of Object.entries(cases)) {
    assert.equal(classifyRuns([entry], { sha: SHA }).state, 'missing', label);
  }
  assert.equal(classifyRuns([], { sha: SHA }).state, 'missing');
  assert.equal(classifyRuns(null, { sha: SHA }).state, 'missing');
});

test('the workflow path is compared without the @ref suffix some listings carry', () => {
  const verdict = classifyRuns([run({ path: `${REQUIRED_WORKFLOW_PATH}@refs/heads/main` })], { sha: SHA });
  assert.equal(verdict.state, 'success');
});

test('anything short of success is not a pass', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'skipped', 'neutral', null]) {
    const verdict = classifyRuns([run({ conclusion })], { sha: SHA });
    assert.equal(verdict.state, 'failure', `conclusion ${conclusion}`);
  }
});

test('a run still in progress is pending, including a re-run of a failed run', () => {
  assert.equal(classifyRuns([run({ status: 'in_progress', conclusion: null })], { sha: SHA }).state, 'pending');
  assert.equal(classifyRuns([run({ status: 'queued', conclusion: null, run_attempt: 2 })], { sha: SHA }).state, 'pending');
});

test('with several runs: one success passes, otherwise the newest attempt is reported', () => {
  const failedThenDispatched = [
    run({ id: 1, conclusion: 'failure', created_at: '2026-01-01T00:00:00Z' }),
    run({ id: 2, event: 'workflow_dispatch', conclusion: 'success', created_at: '2026-01-01T01:00:00Z' }),
  ];
  const passed = classifyRuns(failedThenDispatched, { sha: SHA });
  assert.equal(passed.state, 'success');
  assert.equal(passed.run.id, 2);

  const twoFailures = [
    run({ id: 1, conclusion: 'failure', created_at: '2026-01-01T00:00:00Z' }),
    run({ id: 2, conclusion: 'cancelled', created_at: '2026-01-01T01:00:00Z' }),
  ];
  const failed = classifyRuns(twoFailures, { sha: SHA });
  assert.equal(failed.state, 'failure');
  assert.equal(failed.run.id, 2);
  assert.equal(failed.runs.length, 2);
});

test('failedJobsOf names the failed jobs and their failed steps, and ignores skipped ones', () => {
  const jobs = [
    { name: 'client', status: 'completed', conclusion: 'failure', html_url: 'u1', steps: [{ name: 'install', conclusion: 'success' }, { name: 'Run client tests', conclusion: 'failure' }] },
    { name: 'flake repro', status: 'completed', conclusion: 'skipped' },
    { name: 'server', status: 'completed', conclusion: 'success' },
    { name: 'windows', status: 'completed', conclusion: 'cancelled' },
  ];
  assert.deepEqual(failedJobsOf(jobs), [
    { name: 'client', conclusion: 'failure', url: 'u1', steps: ['Run client tests'] },
    { name: 'windows', conclusion: 'cancelled', url: '', steps: [] },
  ]);
  assert.deepEqual(failedJobsOf(undefined), []);
});

test('describeVerdict says what failed in one line', () => {
  const line = describeVerdict({
    state: 'failure',
    sha: SHA,
    run: { url: 'https://example.test/runs/7', conclusion: 'failure' },
    failed_jobs: [{ name: 'client', steps: ['Run client tests'] }],
  });
  assert.match(line, /did not pass for aaaaaaaa: client \(step: Run client tests\)/);
  assert.match(line, /runs\/7/);
  assert.match(describeVerdict({ state: 'missing', sha: SHA }), /No CI run exists/);
});

// ─── verdictFor / waitForVerdict ─────────────────────────────────────────

function stubGitHub(script) {
  const calls = { runs: 0, jobs: 0 };
  return {
    calls,
    listRuns: async (sha) => {
      const step = script[Math.min(calls.runs, script.length - 1)];
      calls.runs += 1;
      if (step instanceof Error) throw step;
      return typeof step === 'function' ? step(sha) : step;
    },
    listJobs: async () => {
      calls.jobs += 1;
      return [{ name: 'client', status: 'completed', conclusion: 'failure', steps: [] }];
    },
  };
}

test('verdictFor: a failed lookup is unknown, never a pass', async () => {
  const verdict = await verdictFor(stubGitHub([new Error('GitHub 403 (rate limit or missing permission)')]), SHA);
  assert.equal(verdict.state, 'unknown');
  assert.match(verdict.error, /403/);
  assert.notEqual(EXIT[verdict.state], 0);
});

test('verdictFor: a short sha is refused instead of being matched loosely', async () => {
  const github = stubGitHub([[run()]]);
  assert.equal((await verdictFor(github, 'aaaaaaaa')).state, 'unknown');
  assert.equal(github.calls.runs, 0);
});

test('verdictFor: a failure carries the failed job names', async () => {
  const verdict = await verdictFor(stubGitHub([[run({ conclusion: 'failure' })]]), SHA);
  assert.equal(verdict.state, 'failure');
  assert.deepEqual(verdict.failed_jobs.map((job) => job.name), ['client']);
});

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

test('waitForVerdict: waits through pending and returns the final verdict', async () => {
  const clock = fakeClock();
  const github = stubGitHub([
    [],
    [run({ status: 'queued', conclusion: null })],
    [run({ status: 'in_progress', conclusion: null })],
    [run()],
  ]);
  const verdict = await waitForVerdict(github, SHA, { ...clock, intervalMs: 30_000, timeoutMs: 600_000 });
  assert.equal(verdict.state, 'success');
  assert.equal(github.calls.runs, 4);
});

test('waitForVerdict: a sha that never gets a run ends as missing after the grace period', async () => {
  const clock = fakeClock();
  const verdict = await waitForVerdict(stubGitHub([[]]), SHA, {
    ...clock, intervalMs: 60_000, missingGraceMs: 180_000, timeoutMs: 3_600_000,
  });
  assert.equal(verdict.state, 'missing');
  assert.equal(clock.now(), 180_000);
});

test('waitForVerdict: running out of time is still not a pass', async () => {
  const clock = fakeClock();
  const verdict = await waitForVerdict(stubGitHub([[run({ status: 'in_progress', conclusion: null })]]), SHA, {
    ...clock, intervalMs: 60_000, timeoutMs: 150_000,
  });
  assert.equal(verdict.state, 'pending');
  assert.equal(verdict.timed_out, true);
  assert.equal(EXIT[verdict.state], 2);
});

test('waitForVerdict: a transient lookup failure is retried, a persistent one ends unknown', async () => {
  const recovered = await waitForVerdict(stubGitHub([new Error('boom'), [run()]]), SHA, { ...fakeClock(), intervalMs: 1000, timeoutMs: 60_000 });
  assert.equal(recovered.state, 'success');
  const lost = await waitForVerdict(stubGitHub([new Error('boom')]), SHA, { ...fakeClock(), intervalMs: 1000, timeoutMs: 3000 });
  assert.equal(lost.state, 'unknown');
});

// ─── deploy selection ────────────────────────────────────────────────────

const entry = (sha, state, extra = {}) => ({ sha, verdict: { state, run: { id: 1, url: `u-${sha}` }, ...extra } });

test('selectDeployTarget: the newest revision with its own green run wins', () => {
  assert.deepEqual(selectDeployTarget([]), { action: 'none' });

  const tipGreen = selectDeployTarget([entry('c', 'success'), entry('b', 'failure')]);
  assert.equal(tipGreen.action, 'deploy');
  assert.equal(tipGreen.sha, 'c');
  assert.equal(tipGreen.tip_is_target, true);

  // A red tip does not hold back the green revision under it — and does not get deployed.
  const redTip = selectDeployTarget([entry('c', 'failure', { failed_jobs: [{ name: 'client' }] }), entry('b', 'success'), entry('a', 'success')]);
  assert.equal(redTip.action, 'deploy');
  assert.equal(redTip.sha, 'b');
  assert.equal(redTip.tip_is_target, false);
  assert.deepEqual(redTip.tip.failed_jobs, ['client']);

  // A still-running tip does not hold it back either.
  assert.equal(selectDeployTarget([entry('c', 'pending'), entry('b', 'missing'), entry('a', 'success')]).sha, 'a');
});

test('selectDeployTarget: nothing green means nothing is deployed', () => {
  assert.equal(selectDeployTarget([entry('c', 'pending'), entry('b', 'failure')]).action, 'wait');
  assert.equal(selectDeployTarget([entry('c', 'failure'), entry('b', 'missing')]).action, 'blocked');
  assert.equal(selectDeployTarget([entry('c', 'missing')]).action, 'blocked');
  // A lookup that failed is neither "wait" nor "blocked": the host must not guess.
  assert.equal(selectDeployTarget([entry('c', 'unknown', { error: 'GitHub 403' }), entry('b', 'failure')]).action, 'unknown');
});

function makeRepo(t, count) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gate-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' },
  }).trim();
  git('init', '-q', '-b', 'main');
  const shas = [];
  for (let i = 0; i < count; i += 1) {
    fs.writeFileSync(path.join(dir, 'file.txt'), `${i}\n`);
    git('add', 'file.txt');
    git('commit', '-q', '-m', `commit ${i}`);
    shas.push(git('rev-parse', 'HEAD'));
  }
  return { dir, shas, git };
}

const githubByState = (states) => ({
  asked: [],
  async listRuns(sha) {
    this.asked.push(sha);
    const state = states[sha];
    if (state === 'error') throw new Error('GitHub 500');
    if (!state || state === 'missing') return [];
    if (state === 'pending') return [run({ head_sha: sha, status: 'in_progress', conclusion: null })];
    return [run({ head_sha: sha, conclusion: state })];
  },
  async listJobs() { return []; },
});

test('selectForDeploy: walks from the tip down and stops at the first green revision', async (t) => {
  const { dir, shas } = makeRepo(t, 5);
  const [deployed, a, b, c, tip] = shas;
  const github = githubByState({ [tip]: 'failure', [c]: 'pending', [b]: 'success', [a]: 'success' });
  const result = await selectForDeploy(github, { deployed, tip, gitDir: dir });
  assert.equal(result.action, 'deploy');
  assert.equal(result.sha, b);
  assert.deepEqual(github.asked, [tip, c, b], 'older revisions are not asked once a green one is found');
});

test('selectForDeploy: already at the tip, or a tip that does not contain the deployed commit', async (t) => {
  const { dir, shas, git } = makeRepo(t, 3);
  const github = githubByState({});
  assert.equal((await selectForDeploy(github, { deployed: shas[2], tip: shas[2], gitDir: dir })).action, 'none');

  git('checkout', '-q', '-b', 'side', shas[0]);
  fs.writeFileSync(path.join(dir, 'other.txt'), 'x\n');
  git('add', 'other.txt');
  git('commit', '-q', '-m', 'side');
  const side = git('rev-parse', 'HEAD');
  assert.equal((await selectForDeploy(github, { deployed: side, tip: shas[2], gitDir: dir })).action, 'diverged');
  assert.deepEqual(github.asked, [], 'no verdict is asked for when nothing can be deployed');
});

test('selectForDeploy: a tip without a run waits for a grace period, then is reported as blocked', async (t) => {
  const { dir, shas } = makeRepo(t, 2);
  const stateFile = path.join(dir, 'gate-state.json');
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const options = { deployed: shas[0], tip: shas[1], gitDir: dir, stateFile, missingGraceMs: 15 * 60_000, now: () => clock };

  assert.equal((await selectForDeploy(githubByState({}), options)).action, 'wait');
  clock += 14 * 60_000;
  assert.equal((await selectForDeploy(githubByState({}), options)).action, 'wait');
  clock += 2 * 60_000;
  const late = await selectForDeploy(githubByState({}), options);
  assert.equal(late.action, 'blocked');
  assert.equal(late.tip.state, 'missing');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).first_seen), [shas[1]]);
});

test('selectForDeploy: a failed lookup yields unknown, not a deploy', async (t) => {
  const { dir, shas } = makeRepo(t, 3);
  const github = githubByState({ [shas[2]]: 'error', [shas[1]]: 'failure' });
  const result = await selectForDeploy(github, { deployed: shas[0], tip: shas[2], gitDir: dir });
  assert.equal(result.action, 'unknown');
});

// ─── CLI ─────────────────────────────────────────────────────────────────

test('CLI: bad input exits with the "could not be determined" code, never 0', async () => {
  const silence = (fn) => async () => {
    const original = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = () => {};
    try {
      return await fn();
    } finally {
      Object.assign(console, original);
    }
  };
  assert.equal(await silence(() => main([], {}))(), EXIT.unknown);
  assert.equal(await silence(() => main(['status'], { GITHUB_REPOSITORY: 'o/r' }))(), EXIT.unknown);
  assert.equal(await silence(() => main(['wait', '--sha', 'not-a-ref-xyz', '--repo', 'o/r'], {}))(), EXIT.unknown);
  assert.equal(await silence(() => main(['frobnicate'], {}))(), EXIT.unknown);
});
