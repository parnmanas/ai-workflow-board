/**
 * Rules for the MCP servers an account adds to every session and run on its Runtime Hosts
 * (docs/session-mcp-servers.md): what a definition may contain, what its owner sees of it, and how an
 * edit that leaves the hidden values alone is merged with the stored definition.
 */
import { maskSecret } from './mask';

export const MCP_TRANSPORTS = ['http', 'sse', 'stdio'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** What is stored (encrypted) and what the Runtime Host gets. */
export type McpServerDefinition =
  | { transport: 'http' | 'sse'; url: string; headers: Record<string, string> }
  | { transport: 'stdio'; command: string; args: string[]; env: Record<string, string> };

export interface McpPair {
  name: string;
  value: string;
}

/** A definition as its owner sees it: header and environment values are hidden. */
export interface McpServerDefinitionView {
  transport: McpTransport;
  url: string;
  headers: McpPair[];
  command: string;
  args: string[];
  env: McpPair[];
}

/** Names a session already has: AWB's own servers and the ones built into Claude Code and Codex. */
export const RESERVED_MCP_NAMES: ReadonlySet<string> = new Set([
  'awb', 'host', 'claude-artifacts', 'claude-in-chrome', 'computer-use', 'workspace', 'codex_apps',
]);

/** Headers the MCP client of each CLI writes itself. */
const CLIENT_HEADERS = new Set([
  'accept', 'connection', 'content-length', 'content-type', 'host', 'keep-alive', 'last-event-id',
  'mcp-protocol-version', 'mcp-session-id', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export const MCP_LIMITS = {
  servers: 30, name: 32, url: 2_000, pairs: 30, pairName: 120, value: 8_000, command: 1_000, args: 60, arg: 4_000,
} as const;

// One separator at a time: CLIs split `mcp__<server>__<tool>` at the double underscore.
const NAME_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_VALUE_RE = /^[\x20-\x7e]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `maskSecret` puts this in every value it hides; coming back, it means "unchanged". */
const HIDDEN = '••••';
/** `${NAME}`, `{env:NAME}`, `{file:path}`: one CLI fills these in, the next one sends them as they are. */
const PLACEHOLDER_RE = /\$\{[^}]*\}|\{(?:env|file):[^}]*\}/;

export class McpServerInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 400,
    /** The header or variable the message is about. */
    readonly field: string | null = null,
  ) {
    super(message);
  }
}

export function mcpServerName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (name.length > MCP_LIMITS.name || !NAME_RE.test(name)) {
    throw new McpServerInputError('name_invalid', `A name has letters, digits, - and _, and at most ${MCP_LIMITS.name} characters.`);
  }
  if (RESERVED_MCP_NAMES.has(name)) {
    throw new McpServerInputError('name_reserved', `AWB or a CLI already uses the name ${name}. Choose another one.`);
  }
  return name;
}

function literal(text: string, field: string | null = null): string {
  const placeholder = PLACEHOLDER_RE.exec(text)?.[0];
  if (placeholder) {
    throw new McpServerInputError('placeholder', `Enter the value itself instead of ${placeholder.slice(0, 80)}.`, 400, field);
  }
  return text;
}

/** `[{ name, value }]` as the settings page sends it, or a plain object as MCP configuration files write it. */
function pairs(raw: unknown, what: string): McpPair[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw)
    ? raw.map((row) => ({ name: (row as any)?.name, value: (row as any)?.value }))
    : typeof raw === 'object' ? Object.entries(raw as object).map(([name, value]) => ({ name, value })) : null;
  if (!list || list.some((row) => typeof row.name !== 'string' || typeof row.value !== 'string')) {
    throw new McpServerInputError(`${what}_invalid`, 'Each entry needs a name and a text value.');
  }
  if (list.length > MCP_LIMITS.pairs) throw new McpServerInputError('too_many', `At most ${MCP_LIMITS.pairs} entries are allowed.`);
  return list as McpPair[];
}

/** The typed value, or the stored one when the owner left the hidden value alone. */
function valueOf(pair: McpPair, stored: string | undefined, moved: boolean): string {
  const value = pair.value.trim();
  if (value.includes(HIDDEN)) {
    if (stored === undefined) throw new McpServerInputError('value_required', `Enter the value of ${pair.name}.`, 400, pair.name);
    // The saved value belongs to the old site; sending it to another one must be the owner's own act.
    if (moved) throw new McpServerInputError('value_moved', `The address now leads to another site. Enter the value of ${pair.name} again.`, 400, pair.name);
    return stored;
  }
  if (!value) throw new McpServerInputError('value_required', `Enter the value of ${pair.name}.`, 400, pair.name);
  if (value.length > MCP_LIMITS.value || value.includes('\0')) {
    throw new McpServerInputError('value_invalid', `The value of ${pair.name} is too long or has characters that cannot be used.`, 400, pair.name);
  }
  return literal(value, pair.name);
}

function headersOf(raw: unknown, stored: Record<string, string>, moved: boolean): Record<string, string> {
  const saved = new Map(Object.entries(stored).map(([name, value]) => [name.toLowerCase(), value]));
  const out = new Map<string, [string, string]>();
  for (const pair of pairs(raw, 'header')) {
    const name = pair.name.trim();
    const key = name.toLowerCase();
    if (!name || name.length > MCP_LIMITS.pairName || !HEADER_NAME_RE.test(name)) {
      throw new McpServerInputError('header_invalid', `${name || 'An empty name'} is not a header name.`, 400, name);
    }
    if (CLIENT_HEADERS.has(key)) throw new McpServerInputError('header_reserved', `The CLI sets ${name} itself.`, 400, name);
    if (out.has(key)) throw new McpServerInputError('name_twice', `${name} is listed twice.`, 400, name);
    const value = valueOf({ name, value: pair.value }, saved.get(key), moved);
    if (!HEADER_VALUE_RE.test(value)) {
      throw new McpServerInputError('value_invalid', `The value of ${name} has a line break or a character that cannot be sent in a header.`, 400, name);
    }
    out.set(key, [name, value]);
  }
  return Object.fromEntries(out.values());
}

function envOf(raw: unknown, stored: Record<string, string>): Record<string, string> {
  const out = new Map<string, string>();
  for (const pair of pairs(raw, 'env')) {
    const name = pair.name.trim();
    if (name.length > MCP_LIMITS.pairName || !ENV_NAME_RE.test(name)) {
      throw new McpServerInputError('env_invalid', `${name || 'An empty name'} is not an environment variable name.`, 400, name);
    }
    if (out.has(name)) throw new McpServerInputError('name_twice', `${name} is listed twice.`, 400, name);
    out.set(name, valueOf({ name, value: pair.value }, stored[name], false));
  }
  return Object.fromEntries(out);
}

function addressOf(raw: unknown): URL {
  const text = literal(typeof raw === 'string' ? raw.trim() : '');
  let url: URL | null = null;
  try { url = new URL(text); } catch { /* reported below */ }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname || text.length > MCP_LIMITS.url) {
    throw new McpServerInputError('url_invalid', 'Enter an address that starts with https:// or http://.');
  }
  if (url.username || url.password) {
    throw new McpServerInputError('url_has_login', 'Put the login in a header, not in the address.');
  }
  url.hash = '';
  return url;
}

function commandOf(raw: unknown): string {
  const command = typeof raw === 'string' ? raw.trim() : '';
  if (!command) throw new McpServerInputError('command_required', 'Enter the command that starts the MCP server.');
  if (command.length > MCP_LIMITS.command || /[\0\r\n]/.test(command)) {
    throw new McpServerInputError('command_invalid', 'The command is too long or has a line break.');
  }
  return literal(command);
}

function argsOf(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MCP_LIMITS.args
    || raw.some((arg) => typeof arg !== 'string' || arg.length > MCP_LIMITS.arg || arg.includes('\0'))) {
    throw new McpServerInputError('command_invalid', `A command takes at most ${MCP_LIMITS.args} text arguments.`);
  }
  return raw.map((arg) => literal(arg));
}

/** Check a submitted definition and fill in the values its owner left hidden. */
export function mcpServerDefinition(input: Record<string, unknown>, stored: McpServerDefinition | null = null): McpServerDefinition {
  const transport = input.transport as McpTransport;
  if (transport === 'http' || transport === 'sse') {
    const url = addressOf(input.url);
    const before = stored && stored.transport !== 'stdio' ? stored : null;
    return {
      transport,
      url: url.toString(),
      headers: headersOf(input.headers, before?.headers ?? {}, !!before && new URL(before.url).origin !== url.origin),
    };
  }
  if (transport === 'stdio') {
    return {
      transport,
      command: commandOf(input.command),
      args: argsOf(input.args),
      env: envOf(input.env, stored?.transport === 'stdio' ? stored.env : {}),
    };
  }
  throw new McpServerInputError('transport_invalid', `Connection type must be one of ${MCP_TRANSPORTS.join(', ')}.`);
}

const hidden = (values: Record<string, string>): McpPair[] =>
  Object.entries(values).map(([name, value]) => ({ name, value: maskSecret(value) }));

export function mcpServerDefinitionView(definition: McpServerDefinition): McpServerDefinitionView {
  return definition.transport === 'stdio'
    ? { transport: 'stdio', url: '', headers: [], command: definition.command, args: definition.args, env: hidden(definition.env) }
    : { transport: definition.transport, url: definition.url, headers: hidden(definition.headers), command: '', args: [], env: [] };
}

const isTextMap = (value: unknown): value is Record<string, string> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((v) => typeof v === 'string');

/** A stored definition, or null when it is not one (a damaged row). */
export function parseMcpServerDefinition(json: string): McpServerDefinition | null {
  let value: any;
  try { value = JSON.parse(json); } catch { return null; }
  if (value?.transport === 'stdio') {
    return typeof value.command === 'string' && Array.isArray(value.args) && value.args.every((a: unknown) => typeof a === 'string') && isTextMap(value.env)
      ? { transport: 'stdio', command: value.command, args: value.args, env: value.env } : null;
  }
  return (value?.transport === 'http' || value?.transport === 'sse') && typeof value.url === 'string' && URL.canParse(value.url) && isTextMap(value.headers)
    ? { transport: value.transport, url: value.url, headers: value.headers } : null;
}
