// `awb-agent-manager project-check` — run the project check on this host and print it
// (docs/project-check.md). It does not start the manager and does not talk to the server:
// the registered project folders come from what the server last sent (kept in the manager home),
// the session folders from this host's own CLI session records.

import { parseArgs } from 'node:util';
import { AgentSessionStore } from './agent-session-store.js';
import { cliModulesWith } from './clis/index.js';
import {
  formatProjectCheck,
  recalledProjectFolders,
  runProjectCheck,
  type ProjectCheckFolderInput,
  type ProjectCheckSessionInput,
} from './project-check.js';

const USAGE = `Usage: awb-agent-manager project-check [options]

Shows what is left unfinished in this host's project repositories: uncommitted and
unpushed work, stashes, extra worktrees, a detached HEAD, a merge or rebase left open.
Read-only: nothing is fetched. Each remote is only asked for its branch tips (ls-remote).

Options:
      --json               Print the full result as JSON
      --all                Also list repositories with nothing left
      --offline            Do not contact remotes; ahead/behind is as of each clone's last fetch
      --folder <path>      Also check this folder (repeatable)
      --session-days <n>   Include working folders of sessions used in the last n days (default 30)
      --no-sessions        Check only registered and --folder folders
  -h, --help               Show this help
`;

export async function runProjectCheckCli(argv: string[]): Promise<number> {
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        json: { type: 'boolean' },
        all: { type: 'boolean' },
        offline: { type: 'boolean' },
        'no-sessions': { type: 'boolean' },
        folder: { type: 'string', multiple: true },
        'session-days': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err: any) {
    process.stderr.write(`\n  ✗ project-check: ${err?.message ?? err}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const days = values['session-days'] === undefined ? undefined : Number(values['session-days']);
  if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
    process.stderr.write('\n  ✗ project-check: --session-days needs a positive number\n\n');
    return 2;
  }

  const recalled = await recalledProjectFolders();
  const folders: ProjectCheckFolderInput[] = [
    ...recalled.folders,
    ...((values.folder as string[] | undefined) ?? []).map((path) => ({ path })),
  ];
  const sessions: ProjectCheckSessionInput[] = [];
  if (!values['no-sessions']) {
    const store = new AgentSessionStore();
    for (const module of cliModulesWith('sessions')) {
      const listed = await store.listSessions(module.id).catch(() => []);
      for (const s of listed) {
        if (s.cwd) sessions.push({ cli: module.id, session_id: s.session_id, cwd: s.cwd, title: s.title, updated_at: s.updated_at });
      }
    }
  }
  const result = await runProjectCheck({ folders, sessions, remote: !values.offline, sessionDays: days });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(formatProjectCheck(result, { all: Boolean(values.all) }));
  if (!recalled.folders.length) {
    process.stdout.write('\nNo registered project folders are known here yet — the AWB server sends them with its first project check. '
      + 'Only session folders and --folder paths were checked.\n');
  } else if (recalled.saved_at) {
    process.stdout.write(`\nRegistered project folders as of ${recalled.saved_at}. A session running right now is not detected from the command line.\n`);
  }
  return 0;
}
