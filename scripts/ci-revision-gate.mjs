#!/usr/bin/env node
/**
 * ci-revision-gate.mjs — "did the required CI pass for exactly this revision?"
 *
 * One answer, shared by everything that ships a revision:
 *   - the deploy host asks before it checks a revision out (`select`),
 *   - the publish workflows ask before they publish (`wait`),
 *   - an agent asks before it reports a push as verified (`wait` / `status`).
 *
 * The verdict is about ONE commit sha. A green run on a neighbouring commit says
 * nothing: only a completed, successful run of the required workflow whose
 * head_sha is that commit counts. Runs started by `schedule` or `workflow_call`
 * never count — the scheduled dependency audit skips every heavy job and judges
 * advisories published against versions that were already on main, which is not
 * a statement about the revision.
 *
 *   success  a qualifying run completed with conclusion success
 *   pending  no success yet and a qualifying run is still queued / in progress
 *   failure  qualifying runs exist, all completed, none succeeded
 *   missing  no qualifying run exists for this sha
 *
 * Exit codes (status / wait): 0 success · 1 failure · 2 pending · 3 missing ·
 * 4 could not be determined (network, rate limit, bad input). Anything but 0
 * means "do not ship".
 *
 * No dependencies, no install step: it must run from a bare checkout, inside a
 * workflow before `npm ci`, and from a copy kept next to a deploy script.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_WORKFLOW_PATH = '.github/workflows/ci.yml';
/** Events whose run exercises the whole matrix for the pushed tree. */
export const QUALIFYING_EVENTS = ['push', 'workflow_dispatch'];
export const EXIT = { success: 0, failure: 1, pending: 2, missing: 3, unknown: 4 };

const SHA_RE = /^[0-9a-f]{40}$/;

/** `.github/workflows/ci.yml@refs/heads/main` → `.github/workflows/ci.yml`. */
function workflowPathOf(run) {
  return String(run?.path || '').split('@')[0];
}

/**
 * Reduce the workflow runs GitHub lists for a sha to one verdict (pure).
 * `runs` is the `workflow_runs` array of `GET /actions/runs?head_sha=`.
 */
export function classifyRuns(runs, { sha, workflowPath = REQUIRED_WORKFLOW_PATH } = {}) {
  const qualifying = (Array.isArray(runs) ? runs : [])
    .filter((run) => run && run.head_sha === sha)
    .filter((run) => workflowPathOf(run) === workflowPath)
    .filter((run) => QUALIFYING_EVENTS.includes(run.event))
    // Newest first, so the run reported for a failure is the latest attempt.
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || Number(b.id) - Number(a.id));

  const brief = (run) => ({
    id: run.id,
    url: run.html_url || '',
    event: run.event,
    status: run.status,
    conclusion: run.conclusion || null,
    attempt: run.run_attempt || 1,
  });

  if (qualifying.length === 0) return { state: 'missing', sha, run: null, runs: [] };
  const all = qualifying.map(brief);
  const passed = qualifying.find((run) => run.status === 'completed' && run.conclusion === 'success');
  if (passed) return { state: 'success', sha, run: brief(passed), runs: all };
  const open = qualifying.find((run) => run.status !== 'completed');
  if (open) return { state: 'pending', sha, run: brief(open), runs: all };
  return { state: 'failure', sha, run: brief(qualifying[0]), runs: all };
}

/** Failed jobs of a run, with the steps that failed in each (pure). */
export function failedJobsOf(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && job.status === 'completed' && !['success', 'skipped', 'neutral'].includes(job.conclusion))
    .map((job) => ({
      name: job.name,
      conclusion: job.conclusion,
      url: job.html_url || '',
      steps: (job.steps || []).filter((step) => step.conclusion === 'failure').map((step) => step.name),
    }));
}

/**
 * Choose what a deploy host may ship (pure).
 *
 * `candidates` are the commits between the deployed revision (exclusive) and the
 * branch tip (inclusive), newest first, each with its verdict. The newest commit
 * with its own successful run is the target — a red or still-running tip does
 * not hold back an older revision that passed, and never lends its neighbours a
 * verdict. Commits without a run (the middle of a multi-commit push) are skipped.
 */
export function selectDeployTarget(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) return { action: 'none' };
  const tip = list[0];
  const target = list.find((entry) => entry.verdict?.state === 'success');
  if (target) {
    return { action: 'deploy', sha: target.sha, run: target.verdict.run, tip_is_target: target.sha === tip.sha, tip: tipSummary(tip) };
  }
  if (list.some((entry) => entry.verdict?.state === 'unknown')) {
    return { action: 'unknown', tip: tipSummary(tip) };
  }
  if (list.some((entry) => entry.verdict?.state === 'pending')) {
    return { action: 'wait', tip: tipSummary(tip) };
  }
  return { action: 'blocked', tip: tipSummary(tip) };
}

function tipSummary(entry) {
  const verdict = entry.verdict || {};
  return {
    sha: entry.sha,
    state: verdict.state || 'unknown',
    run_url: verdict.run?.url || '',
    failed_jobs: (verdict.failed_jobs || []).map((job) => job.name),
    error: verdict.error || '',
  };
}

/** One line a person can act on. */
export function describeVerdict(verdict) {
  const short = String(verdict.sha || '').slice(0, 8);
  const url = verdict.run?.url ? ` ${verdict.run.url}` : '';
  switch (verdict.state) {
    case 'success':
      return `CI passed for ${short}.${url}`;
    case 'pending':
      return `CI is still running for ${short}.${url}`;
    case 'failure': {
      const jobs = (verdict.failed_jobs || []).map((job) => {
        const steps = job.steps?.length ? ` (step: ${job.steps.join(', ')})` : '';
        return `${job.name}${steps}`;
      });
      const what = jobs.length ? `: ${jobs.join('; ')}` : ` (${verdict.run?.conclusion || 'not successful'})`;
      return `CI did not pass for ${short}${what}.${url}`;
    }
    case 'missing':
      return `No CI run exists for ${short}. Only a run of ${REQUIRED_WORKFLOW_PATH} on this exact commit counts.`;
    default:
      return `CI verdict for ${short} could not be determined: ${verdict.error || 'unknown error'}`;
  }
}

// ─── GitHub access ───────────────────────────────────────────────────────

function parseRepoSlug(url) {
  const match = String(url || '').trim().match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

export function resolveRepo({ repo, env = process.env, gitDir = process.cwd() } = {}) {
  if (repo) return repo;
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  const remote = spawnSync('git', ['-C', gitDir, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  const slug = remote.status === 0 ? parseRepoSlug(remote.stdout) : null;
  if (!slug) throw new Error('cannot tell which GitHub repository to ask — pass --repo owner/name');
  return slug;
}

export function createGitHub({ repo, token, fetchImpl = fetch, apiBase = 'https://api.github.com' }) {
  async function get(path) {
    const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ci-revision-gate' };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetchImpl(`${apiBase}/repos/${repo}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      const limited = response.status === 403 || response.status === 429;
      throw new Error(`GitHub ${response.status}${limited ? ' (rate limit or missing permission)' : ''} for ${path}`);
    }
    return response.json();
  }
  return {
    listRuns: async (sha) => (await get(`/actions/runs?head_sha=${sha}&per_page=100`)).workflow_runs || [],
    listJobs: async (runId) => (await get(`/actions/runs/${runId}/jobs?per_page=100&filter=latest`)).jobs || [],
  };
}

/** Verdict for one sha. Never throws: a lookup that fails is `unknown`, not a pass. */
export async function verdictFor(github, sha, { workflowPath = REQUIRED_WORKFLOW_PATH, withJobs = true } = {}) {
  if (!SHA_RE.test(String(sha))) return { state: 'unknown', sha, error: 'not a full 40-character commit sha' };
  try {
    const verdict = classifyRuns(await github.listRuns(sha), { sha, workflowPath });
    if (withJobs && verdict.state === 'failure' && verdict.run?.id) {
      try {
        verdict.failed_jobs = failedJobsOf(await github.listJobs(verdict.run.id));
      } catch {
        verdict.failed_jobs = [];
      }
    }
    return verdict;
  } catch (error) {
    return { state: 'unknown', sha, error: error?.message || String(error) };
  }
}

/**
 * Poll until the verdict is final. A sha with no run yet is treated as pending
 * for `missingGraceMs` (the run appears a few seconds after the push lands).
 */
export async function waitForVerdict(github, sha, {
  timeoutMs = 45 * 60_000,
  intervalMs = 30_000,
  missingGraceMs = 10 * 60_000,
  workflowPath = REQUIRED_WORKFLOW_PATH,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onTick = () => {},
} = {}) {
  const started = now();
  let last = null;
  for (;;) {
    last = await verdictFor(github, sha, { workflowPath });
    const elapsed = now() - started;
    const final = last.state === 'success' || last.state === 'failure' || (last.state === 'missing' && elapsed >= missingGraceMs);
    if (final) return last;
    if (last.state === 'unknown' && !SHA_RE.test(String(sha))) return last;
    if (elapsed + intervalMs > timeoutMs) {
      // Out of time: report what we last saw. `missing` inside the grace window
      // and `unknown` stay non-passing either way.
      return { ...last, timed_out: true };
    }
    onTick(last, elapsed);
    await sleep(intervalMs);
  }
}

// ─── deploy selection (impure shell around selectDeployTarget) ───────────

function git(gitDir, args) {
  const result = spawnSync('git', ['-C', gitDir, ...args], { encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout || '').trim() };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

export async function selectForDeploy(github, {
  deployed, tip, gitDir, stateFile = null, max = 30, missingGraceMs = 15 * 60_000, now = () => Date.now(),
}) {
  if (deployed === tip) return { action: 'none', deployed, tip: { sha: tip } };
  if (!git(gitDir, ['merge-base', '--is-ancestor', deployed, tip]).ok) {
    return { action: 'diverged', deployed, tip: { sha: tip } };
  }
  const listed = git(gitDir, ['rev-list', '--first-parent', `--max-count=${max}`, `${deployed}..${tip}`]);
  const shas = listed.ok ? listed.out.split('\n').filter(Boolean) : [];
  if (shas.length === 0) return { action: 'none', deployed, tip: { sha: tip } };

  // When did this host first see each tip? A tip with no run yet is pending for
  // a grace period, then reported as missing instead of waiting forever.
  const state = stateFile ? readJson(stateFile, {}) : {};
  const firstSeen = state.first_seen && typeof state.first_seen === 'object' ? state.first_seen : {};
  if (!firstSeen[tip]) firstSeen[tip] = new Date(now()).toISOString();
  for (const sha of Object.keys(firstSeen)) if (!shas.includes(sha)) delete firstSeen[sha];
  if (stateFile) writeJsonAtomic(stateFile, { ...state, first_seen: firstSeen });

  const candidates = [];
  for (const sha of shas) {
    // Only the tip's failed jobs are reported, so only the tip pays for the lookup.
    const verdict = await verdictFor(github, sha, { withJobs: sha === tip });
    if (sha === tip && verdict.state === 'missing' && now() - Date.parse(firstSeen[tip]) < missingGraceMs) {
      verdict.state = 'pending';
      verdict.note = 'no run yet';
    }
    candidates.push({ sha, verdict });
    if (verdict.state === 'success') break; // newest green found — older ones cannot win
  }
  return { ...selectDeployTarget(candidates), deployed };
}

// ─── CLI ─────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    if (eq > 0) {
      options[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) {
      options[arg.slice(2)] = rest[i + 1];
      i += 1;
    } else {
      options[arg.slice(2)] = true;
    }
  }
  return { command, options };
}

function minutes(value, fallback) {
  if (value === undefined || value === true) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`not a number of minutes: ${value}`);
  return n * 60_000;
}

function resolveSha(value, gitDir) {
  if (!value || value === true) throw new Error('--sha is required');
  if (SHA_RE.test(value)) return value;
  const resolved = git(gitDir, ['rev-parse', '--verify', `${value}^{commit}`]);
  if (!resolved.ok || !SHA_RE.test(resolved.out)) throw new Error(`cannot resolve ${value} to a commit`);
  return resolved.out;
}

function report(verdict, { json }) {
  const line = describeVerdict(verdict);
  if (json) console.log(JSON.stringify(verdict));
  else console.log(line);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, [
      `verdict=${verdict.state}`,
      `run_url=${verdict.run?.url || ''}`,
      `failed_jobs=${(verdict.failed_jobs || []).map((job) => job.name).join(', ')}`,
    ].join('\n') + '\n');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**CI gate — ${verdict.state}**: ${line}\n`);
  }
}

const USAGE = `usage:
  ci-revision-gate.mjs status --sha <commit> [--repo owner/name] [--json]
  ci-revision-gate.mjs wait   --sha <commit> [--timeout <min>] [--interval <sec>] [--missing-grace <min>] [--json]
  ci-revision-gate.mjs select --deployed <sha> --tip <sha> --git-dir <dir> [--state <file>]

exit: 0 success · 1 failure · 2 pending · 3 missing · 4 unknown
env:  GITHUB_TOKEN or GH_TOKEN (optional, raises the rate limit) · CI_GATE_API_BASE (default https://api.github.com)`;

export async function main(argv = process.argv.slice(2), env = process.env) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return EXIT.unknown;
  }
  const { command, options } = parsed;
  if (!['status', 'wait', 'select'].includes(command)) {
    console.error(USAGE);
    return EXIT.unknown;
  }
  const gitDir = typeof options['git-dir'] === 'string' ? options['git-dir'] : process.cwd();
  try {
    const repo = resolveRepo({ repo: typeof options.repo === 'string' ? options.repo : '', env, gitDir });
    const github = createGitHub({
      repo,
      token: env.GITHUB_TOKEN || env.GH_TOKEN || '',
      // GitHub Enterprise, or a stub server in the deploy script's scenario tests.
      apiBase: (env.CI_GATE_API_BASE || 'https://api.github.com').replace(/\/+$/, ''),
    });

    if (command === 'select') {
      const result = await selectForDeploy(github, {
        deployed: resolveSha(options.deployed, gitDir),
        tip: resolveSha(options.tip, gitDir),
        gitDir,
        stateFile: typeof options.state === 'string' ? options.state : null,
      });
      console.log(JSON.stringify(result));
      return 0;
    }

    const sha = resolveSha(options.sha, gitDir);
    const verdict = command === 'status'
      ? await verdictFor(github, sha)
      : await waitForVerdict(github, sha, {
        timeoutMs: minutes(options.timeout, 45 * 60_000),
        intervalMs: options.interval && options.interval !== true ? Number(options.interval) * 1000 : 30_000,
        missingGraceMs: minutes(options['missing-grace'], 10 * 60_000),
        onTick: (seen, elapsed) => {
          if (!options.json) console.error(`[${Math.round(elapsed / 1000)}s] ${describeVerdict(seen)}`);
        },
      });
    report(verdict, { json: Boolean(options.json) });
    return EXIT[verdict.state] ?? EXIT.unknown;
  } catch (error) {
    console.error(`ci-revision-gate: ${error?.message || error}`);
    if (command === 'select') console.log(JSON.stringify({ action: 'unknown', error: error?.message || String(error) }));
    return EXIT.unknown;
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
