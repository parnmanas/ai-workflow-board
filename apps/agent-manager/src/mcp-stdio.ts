/**
 * `node mcp-stdio.js <VARIABLE>` — starts one of the account's MCP servers (lib/account-mcp-servers.ts) for a CLI.
 *
 * The variable holds `{ command, args, env }` as JSON. Every CLI starts these servers through here, because that
 *   - marks the server as a part of the CLI: a server that is still there when a run ends would otherwise count as work
 *     the agent left behind, and the run would fail (lib/process-tree.ts);
 *   - keeps the values out of the CLI's argument list, and AWB's own key away from a program AWB did not write;
 *   - starts a Windows `.cmd` program the same way for every CLI.
 * The server talks to the CLI over the inherited pipes; nothing is relayed.
 */
import crossSpawn from 'cross-spawn';

const STOP_GRACE_MS = 3_000;
const variable = process.argv[2] ?? '';

function readStart(): { command: string; args: string[]; env: Record<string, string> } {
  try {
    return JSON.parse(process.env[variable] ?? '');
  } catch {
    process.stderr.write(`mcp-stdio: no start command in ${variable || 'the environment'}\n`);
    process.exit(2);
  }
}

const start = readStart();
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AWB_/i.test(name)));
const child = crossSpawn(start.command, start.args, { stdio: 'inherit', env: { ...inherited, ...start.env }, windowsHide: true });
child.once('error', (err: NodeJS.ErrnoException) => {
  process.stderr.write(`mcp-stdio: cannot start ${start.command}: ${err.code ?? err.message}\n`);
  process.exit(127);
});
child.once('exit', (code) => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    child.kill(signal);
    setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS).unref();
  });
}
