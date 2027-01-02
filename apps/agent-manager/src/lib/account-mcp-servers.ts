/**
 * The MCP servers an account adds to every session and run on its hosts (docs/session-mcp-servers.md).
 *
 * They arrive with the credential answer of each start (agent-env-credentials.ts), tokens in clear. Each CLI gets them
 * through a channel that keeps those tokens out of argument lists and logs: ACP `mcpServers` for sessions and Hermes,
 * the private per-run config file for Claude, the child's environment for Codex and OpenCode.
 * A name AWB itself uses stays AWB's.
 */
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliAdapter } from './cli-adapters/base.js';
import { findOnPath } from './find-on-path.js';
import { log } from './logging.js';
import type { AcpMcpServer } from './runtime/acp/acp-types.js';

/** One server as AWB sends it — `McpServerLaunch` in apps/server/src/modules/session-mcp/account-mcp-launch.ts. */
export type AccountMcpServer = { id: string; name: string } & (
  | { transport: 'http' | 'sse'; url: string; headers: Record<string, string> }
  | { transport: 'stdio'; command: string; args: string[]; env: Record<string, string> }
);

/** A server a session or run does without. `code` is one of {@link PROBLEMS}; the client has the same words (sessionMcp.logic.ts). */
export interface McpProblem {
  name: string;
  code: string;
  detail?: string | null;
}

const PROBLEMS: Record<string, string> = {
  // Found out by connecting (mcp-check.ts).
  timeout: 'no answer',
  unauthorized: 'the login was refused',
  http_error: 'the address answered with an error',
  unreachable: 'the address cannot be reached',
  not_mcp: 'the address is not an MCP server',
  // Known without trying.
  sse_unsupported: 'this CLI cannot use SSE servers',
  name_in_use: "this host's own settings of the CLI already have a server with this name",
  cli_unsupported: 'AWB cannot add MCP servers to this CLI yet',
};

export const mcpProblemText = ({ name, code, detail }: McpProblem): string =>
  `${name} (${[PROBLEMS[code] ?? code, detail].filter(Boolean).join(', ')})`;

/** How one run of a CLI gets the servers. `args` are visible to everybody on the host: no header or variable value in them. */
export interface AccountMcpLaunch {
  /** Entries for the run's `--mcp-config` file. */
  config: Record<string, unknown>;
  args: string[];
  env: Record<string, string>;
  skipped: McpProblem[];
}

const NAME_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const AWB_NAMES = new Set(['awb', 'host']);

const isTextMap = (value: unknown): value is Record<string, string> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((v) => typeof v === 'string');

function parseServer(row: any): AccountMcpServer | null {
  if (typeof row?.id !== 'string' || typeof row.name !== 'string' || !NAME_RE.test(row.name) || AWB_NAMES.has(row.name)) return null;
  const { id, name, transport } = row;
  if (transport === 'stdio') {
    return typeof row.command === 'string' && row.command && Array.isArray(row.args)
      && row.args.every((arg: unknown) => typeof arg === 'string') && isTextMap(row.env)
      ? { id, name, transport, command: row.command, args: row.args, env: row.env } : null;
  }
  return (transport === 'http' || transport === 'sse') && URL.canParse(row.url) && isTextMap(row.headers)
    ? { id, name, transport, url: row.url, headers: row.headers } : null;
}

/** `~/` is the home of whoever runs the manager — a run may have a home directory of its own. */
const expandHome = (value: string): string => (/^~[\\/]/.test(value) ? homedir() + value.slice(1) : value);

/**
 * The servers of an agent-env answer, ready to start here: `~/` expanded and a bare command found on PATH (ACP wants an
 * absolute path). A command that is not there keeps its name, so the failure names what is missing.
 */
export async function readAccountMcpServers(raw: unknown): Promise<AccountMcpServer[]> {
  const servers = new Map<string, AccountMcpServer>();
  for (const row of Array.isArray(raw) ? raw : []) {
    const server = parseServer(row);
    if (!server || servers.has(server.name)) continue;
    if (server.transport === 'stdio') {
      const command = expandHome(server.command);
      server.command = /[\\/]/.test(command) ? command : await findOnPath(command) ?? command;
      server.args = server.args.map(expandHome);
    }
    servers.set(server.name, server);
  }
  return [...servers.values()];
}

/** `.ts` when the manager runs from its sources. */
const STDIO_SCRIPT = fileURLToPath(new URL(`../mcp-stdio${extname(import.meta.url)}`, import.meta.url));

/** How a CLI starts a server that is a command: through mcp-stdio.ts, which reads the real command from `variable`. */
export function stdioStart(
  server: Extract<AccountMcpServer, { transport: 'stdio' }>,
  variable = 'AWB_MCP_SERVER',
): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: STDIO_SCRIPT.endsWith('.ts') ? 'tsx' : process.execPath,
    args: [STDIO_SCRIPT, variable],
    env: { [variable]: JSON.stringify({ command: server.command, args: server.args, env: server.env }) },
  };
}

const nameValues = (values: Record<string, string>) => Object.entries(values).map(([name, value]) => ({ name, value }));

/** For `session/new` and `session/load`. An adapter refuses the whole session over an SSE server it did not announce. */
export function acpAccountMcp(
  servers: readonly AccountMcpServer[],
  capabilities: unknown,
): { servers: AcpMcpServer[]; skipped: McpProblem[] } {
  const out: AcpMcpServer[] = [];
  const skipped: McpProblem[] = [];
  for (const server of servers) {
    if (server.transport === 'stdio') {
      const { command, args, env } = stdioStart(server);
      out.push({ name: server.name, command, args, env: nameValues(env) });
    } else if (server.transport === 'sse' && (capabilities as { sse?: unknown } | null | undefined)?.sse !== true) {
      skipped.push({ name: server.name, code: 'sse_unsupported' });
    } else {
      out.push({ type: server.transport, name: server.name, url: server.url, headers: nameValues(server.headers) });
    }
  }
  return { servers: out, skipped };
}

export function logAccountMcp(tag: string, servers: readonly AccountMcpServer[], skipped: readonly McpProblem[]): void {
  const left = new Set(skipped.map((s) => s.name));
  const added = servers.filter((s) => !left.has(s.name)).map((s) => s.name);
  if (added.length) log(`${tag} account MCP servers: ${added.join(', ')}`);
  for (const problem of skipped) log(`${tag} account MCP server left out: ${mcpProblemText(problem)}`);
}

/** The servers in the form this CLI takes them for one run. The run goes ahead without them when that fails. */
export async function accountMcpForRun(
  adapter: CliAdapter,
  servers: readonly AccountMcpServer[],
  cliHomeDir: string | null | undefined,
  tag: string,
): Promise<AccountMcpLaunch> {
  const none: AccountMcpLaunch = { config: {}, args: [], env: {}, skipped: [] };
  if (!servers.length) return none;
  try {
    const launch = await adapter.accountMcp(servers, cliHomeDir);
    logAccountMcp(tag, servers, launch.skipped);
    return launch;
  } catch (err: any) {
    // First line only: a parse error quotes the settings file it could not read.
    log(`${tag} account MCP servers left out: ${String(err?.message ?? err).split('\n')[0]}`);
    return none;
  }
}

/** Copies a `--mcp-config` file with the account's servers added. What the file already names stays as it is. */
export async function writeMcpConfigWith(source: string, target: string, servers: Record<string, unknown>): Promise<void> {
  const config = JSON.parse(await fsp.readFile(source, 'utf8'));
  await fsp.writeFile(target, JSON.stringify({ ...config, mcpServers: { ...servers, ...config.mcpServers } }), { mode: 0o600 });
}
