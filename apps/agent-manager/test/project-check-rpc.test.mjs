// Project check over the agent-session reverse RPC (`project_check`) — how the
// AWB server asks a host what is left unfinished in its project repositories.
// The reply carries the same result the command line prints; only the host's
// own account may ask.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp, mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

// The manager home is fixed when its modules load — point it at a scratch folder first.
// Canonical, as git reports it (no Windows 8.3 short name, no macOS /var symlink).
const HOME = realpathSync.native(mkdtempSync(join(tmpdir(), 'awb-project-check-rpc-')));
process.env.AWB_AGENT_MANAGER_HOME = HOME;
const { AgentSessionRunner } = await import('../dist/lib/agent-session-runner.js');
const { AgentSessionStore } = await import('../dist/lib/agent-session-store.js');
const { recalledProjectFolders } = await import('../dist/lib/project-check.js');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function makeRepo(name) {
  const repo = join(HOME, name);
  await fsp.mkdir(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  await fsp.writeFile(join(repo, 'README.md'), 'one\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-q', '-m', 'first']);
  return repo;
}

test('project_check RPC: checks registered and session folders, for the owning account only', async (t) => {
  const registered = await makeRepo('registered');
  await fsp.writeFile(join(registered, 'left-behind.txt'), 'x\n');
  const visited = await makeRepo('visited');
  const ticket = join(visited, '.awb', 'wt', 'abcd1234');
  git(visited, ['worktree', 'add', '-q', '-b', 'ticket/abcd1234', ticket]);

  // An empty CLI home per CLI, and one AWB-opened session recorded in a second repository.
  const emptyHome = join(HOME, 'cli-home');
  await fsp.mkdir(emptyHome, { recursive: true });
  const indexPath = join(HOME, 'agent-sessions.json');
  await fsp.writeFile(indexPath, JSON.stringify({ version: 1, sessions: [
    { cli: 'claude', session_id: 'sess-1', cwd: visited, title: 'Port to UE 5.9', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
  ] }));
  const store = new AgentSessionStore({
    homes: { claude: emptyHome, codex: emptyHome, opencode: emptyHome, hermes: emptyHome },
    indexPath,
    exec: async () => '',
  });

  const replies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    replies.push(JSON.parse(init.body));
    return new Response('{}');
  });
  const runner = new AgentSessionRunner(
    { apiKey: 'test', url: 'http://127.0.0.1', account_id: 'owner' },
    { getManagerId: () => 'host', store, activeWorktreeSlugs: () => ['abcd1234'] },
  );
  t.after(() => runner.stopAll());

  const rpc = {
    request_id: 'r1', cli: 'claude', op: 'project_check', manager_id: 'host', account_id: 'owner',
    project_check: { folders: [{ path: registered, project_id: 'p1', project: 'Demo' }], remote: false },
  };
  await runner.handle({ ...rpc, account_id: 'other' });
  await runner.handle({ ...rpc, manager_id: 'other' });
  assert.deepEqual(replies.map((r) => r.code), ['account_access_denied', 'account_access_denied'], 'another account or host gets nothing');
  assert.deepEqual((await recalledProjectFolders()).folders, [], 'and a refused request leaves no trace');

  await runner.handle(rpc);
  const reply = replies.at(-1);
  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 400));
  const result = reply.result;
  assert.equal(result.remote_requested, false);
  const byPath = new Map(result.repositories.map((repo) => [repo.path, repo]));
  assert.deepEqual([...byPath.keys()].sort(), [registered, visited].sort());

  const demo = byPath.get(registered);
  assert.deepEqual(demo.sources, ['project']);
  assert.equal(demo.project, 'Demo');
  assert.deepEqual(demo.leftovers, ['untracked']);
  assert.deepEqual(demo.busy_sessions, []);

  const other = byPath.get(visited);
  assert.deepEqual(other.sources, ['session'], 'found through the session that worked there');
  assert.equal(other.last_session.session_id, 'sess-1');
  assert.equal(other.last_session.title, 'Port to UE 5.9');
  assert.deepEqual(other.busy_sessions.map((s) => [s.cli, s.session_id]), [['ticket', 'abcd1234']], 'a running ticket worktree keeps its repository in use');

  // What the server sent is kept for `awb-agent-manager project-check` on the host.
  assert.deepEqual((await recalledProjectFolders()).folders, [{ path: registered, project_id: 'p1', project: 'Demo' }]);
});
