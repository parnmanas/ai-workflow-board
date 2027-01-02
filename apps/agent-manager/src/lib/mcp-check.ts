/**
 * Connects to the account's MCP servers from this host (docs/session-mcp-servers.md): for the `mcp_check` RPC behind
 * Settings → Session MCP servers, and before a CLI starts with them.
 *
 * The host checks, not the AWB server: an address may exist in this network only and a command on this computer only.
 * It connects as a CLI would, with the same headers, and starts a command through mcp-stdio.ts.
 * An answer never contains the value of a header or of a variable.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { mcpProblemText, readAccountMcpServers, stdioStart, type AccountMcpServer, type McpProblem } from './account-mcp-servers.js';
import { fetchAgentEnv } from './agent-env-credentials.js';
import { log } from './logging.js';
import type { AwbConfig } from './rest.js';

/** One server of an `mcp_check` answer (server: session-mcp.service.ts). `code` names the reason of a failure. */
export interface McpCheckResult {
  id: string;
  ok: boolean;
  tools: string[];
  code: string | null;
  detail: string | null;
}

/** A package runner may have to download the server first. The AWB server waits 75 s for the answer. */
const LIMIT_MS = 40_000;
/** How long an address may hold up the start of a session or run. */
const START_LIMIT_MS = 10_000;
const MAX_TOOLS = 300;

class CheckTimeout extends Error {}

export async function checkAccountMcpServers(
  config: AwbConfig,
  accountId: string,
  ids: readonly string[],
  limitMs = LIMIT_MS,
): Promise<McpCheckResult[]> {
  let servers: AccountMcpServer[];
  try {
    // Asked anew: the owner may have changed the server a moment ago.
    servers = await readAccountMcpServers((await fetchAgentEnv(config, accountId))?.mcp_servers);
  } catch (err: any) {
    return ids.map((id) => ({ id, ok: false, tools: [], code: 'logins_unavailable', detail: err?.message ?? null }));
  }
  return Promise.all(servers.filter((server) => ids.includes(server.id)).map((server) => check(server, limitMs)));
}

/**
 * Tries each address before a CLI does. An address that never answers is left out: OpenCode and Hermes could not open
 * the session at all, and Claude would hold back its first answer for half a minute. After any other failure the CLI
 * still gets the server, because it fails there just as fast, or connects where this host's Node cannot.
 */
export async function tryMcpServers(
  servers: readonly AccountMcpServer[],
  tag: string,
  limitMs = START_LIMIT_MS,
): Promise<{ servers: AccountMcpServer[]; problems: McpProblem[] }> {
  const problems: McpProblem[] = [];
  const tried = await Promise.all(servers.map(async (server) => {
    const { code, detail } = server.transport === 'stdio' ? { code: null, detail: null } : await check(server, limitMs);
    if (code) problems.push({ name: server.name, code, detail });
    return code !== 'timeout';
  }));
  for (const problem of problems) log(`${tag} account MCP server did not connect: ${mcpProblemText(problem)}`);
  return { servers: servers.filter((_, i) => tried[i]), problems };
}

async function check(server: AccountMcpServer, limitMs: number): Promise<McpCheckResult> {
  let stderr = '';
  const transport = open(server, (text) => { stderr = (stderr + text).slice(-4_000); });
  const client = new Client({ name: 'awb-agent-manager', version: '1' });
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CheckTimeout()), limitMs); });
  try {
    const tools = await Promise.race([listTools(client, transport, limitMs), limit]);
    return { id: server.id, ok: true, tools, code: null, detail: null };
  } catch (err) {
    // The last words of a command arrive a moment after its end.
    await new Promise((resolve) => setImmediate(resolve));
    return { id: server.id, ok: false, tools: [], ...explain(err, server, stderr) };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}

function open(server: AccountMcpServer, onStderr: (text: string) => void) {
  if (server.transport === 'stdio') {
    const { command, args, env } = stdioStart(server);
    const transport = new StdioClientTransport({ command, args, env: { ...getDefaultEnvironment(), ...env }, stderr: 'pipe' });
    transport.stderr?.on('data', (chunk) => onStderr(String(chunk)));
    return transport;
  }
  const Transport = server.transport === 'sse' ? SSEClientTransport : StreamableHTTPClientTransport;
  return new Transport(new URL(server.url), { requestInit: { headers: server.headers } });
}

async function listTools(client: Client, transport: ReturnType<typeof open>, timeout: number): Promise<string[]> {
  await client.connect(transport, { timeout });
  const names: string[] = [];
  if (client.getServerCapabilities()?.tools) {
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor }, { timeout });
      names.push(...page.tools.map((tool) => tool.name));
      cursor = page.nextCursor;
    } while (cursor && names.length < MAX_TOOLS);
  }
  if (transport instanceof StreamableHTTPClientTransport) {
    // Ends the session at the server. Not worth waiting for when it does not answer.
    await Promise.race([transport.terminateSession().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  }
  return names.slice(0, MAX_TOOLS);
}

function explain(err: any, server: AccountMcpServer, stderr: string): { code: string; detail: string | null } {
  const timedOut = err instanceof CheckTimeout || err?.code === ErrorCode.RequestTimeout || err?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
  if (server.transport === 'stdio') {
    const said = lastLine(stderr, Object.values(server.env));
    if (said?.startsWith('mcp-stdio: cannot start') && said.endsWith('ENOENT')) return { code: 'command_not_found', detail: server.command };
    return { code: timedOut ? 'timeout' : 'exited', detail: said };
  }
  if (timedOut) return { code: 'timeout', detail: null };
  // Both HTTP transports put the response status into `code`; a JSON-RPC error has a negative one.
  const status = typeof err?.code === 'number' ? err.code : 0;
  if (status === 401 || status === 403) return { code: 'unauthorized', detail: `HTTP ${status}` };
  if (status >= 300) return { code: 'http_error', detail: `HTTP ${status}` };
  const network = err?.cause?.code ?? /\b(?:E[A-Z]{3,}(?:_[A-Z]+)*|[A-Z_]*CERT[A-Z_]*|UND_ERR_[A-Z_]+)\b/.exec(String(err?.message))?.[0];
  return network || /fetch failed/.test(String(err?.message))
    ? { code: 'unreachable', detail: typeof network === 'string' ? network : null }
    : { code: 'not_mcp', detail: null };
}

/** The last thing the command said, without the values its owner entered. */
function lastLine(text: string, secrets: readonly string[]): string | null {
  let line = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/).map((part) => part.trim()).filter(Boolean).at(-1);
  if (!line) return null;
  for (const secret of secrets) if (secret.length >= 4) line = line.replaceAll(secret, '••••');
  return line.slice(0, 300);
}
