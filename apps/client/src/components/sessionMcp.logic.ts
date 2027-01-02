// Settings → Session MCP servers (docs/session-mcp-servers.md): the form, the one-line command and what a check found.
import { t } from '../i18n/core';
import type { SessionMcpHost, SessionMcpHostCheck, SessionMcpPair, SessionMcpServer, SessionMcpServerInput } from '../types';

/** The form. `commandLine` is the command with its arguments; `hostIds` null = every host. */
export interface McpDraft {
  name: string;
  transport: SessionMcpServer['transport'];
  url: string;
  headers: SessionMcpPair[];
  commandLine: string;
  env: SessionMcpPair[];
  hostIds: string[] | null;
}

// A new address starts with the one header nearly every server with a login wants. Left empty, it is not sent.
const LOGIN_HEADER: SessionMcpPair = { name: 'Authorization', value: '' };
const NO_VARIABLE: SessionMcpPair = { name: '', value: '' };

export function newDraft(over: Partial<McpDraft> = {}): McpDraft {
  return { name: '', transport: 'http', url: '', headers: [LOGIN_HEADER], commandLine: '', env: [NO_VARIABLE], hostIds: null, ...over };
}

/** A removed host leaves its id behind in the server; the form offers only hosts that are still there. */
export function draftOf(server: SessionMcpServer, hosts: SessionMcpHost[]): McpDraft {
  return newDraft({
    name: server.name,
    transport: server.transport,
    url: server.url,
    ...(server.headers.length ? { headers: server.headers } : {}),
    commandLine: server.command ? joinCommandLine([server.command, ...server.args]) : '',
    ...(server.env.length ? { env: server.env } : {}),
    hostIds: server.host_ids && server.host_ids.filter(id => hosts.some(host => host.id === id)),
  });
}

/** What the form sends, or null when a quote in the command line is not closed. */
export function draftInput(draft: McpDraft): SessionMcpServerInput | null {
  const filled = (pairs: SessionMcpPair[]) => pairs
    .map(({ name, value }) => ({ name: name.trim(), value: value.trim() }))
    .filter(({ name, value }) => value || (name && name !== LOGIN_HEADER.name));
  const common = { name: draft.name, transport: draft.transport, host_ids: draft.hostIds };
  if (draft.transport !== 'stdio') return { ...common, url: draft.url.trim(), headers: filled(draft.headers) };
  const words = splitCommandLine(draft.commandLine);
  return words && { ...common, command: words[0] ?? '', args: words.slice(1), env: filled(draft.env) };
}

/**
 * The words of a command line; null when a quote is not closed. A backslash stays as typed (Windows paths), except
 * before a double quote inside double quotes.
 */
export function splitCommandLine(line: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === '\\' && quote === '"' && line[i + 1] === '"') { word += '"'; i++; }
      else if (char === quote) quote = '';
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? '') + char;
  }
  if (quote) return null;
  return word === null ? words : [...words, word];
}

/** The opposite of {@link splitCommandLine}. */
export function joinCommandLine(words: string[]): string {
  return words.map(word => {
    if (word && !/[\s"']/.test(word)) return word;
    return !word.includes('"') && !word.endsWith('\\') ? `"${word}"` : `'${word.replaceAll("'", `'"'"'`)}'`;
  }).join(' ');
}

/** Most servers want "Bearer " in front of a token; a token alone is the usual slip. */
export const looksLikeBareToken = ({ name, value }: SessionMcpPair): boolean =>
  name.trim().toLowerCase() === 'authorization' && /^\S{12,}$/.test(value.trim()) && !value.includes('••••');

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const pairsOf = (value: unknown): SessionMcpPair[] => (isObject(value) ? Object.entries(value).map(([name, entry]) => ({ name, value: String(entry) })) : []);

/**
 * The servers in a piece of MCP settings as server guides print it for Claude, Cursor, VS Code or OpenCode:
 * `{"mcpServers": {"name": {…}}}`, the inner part of it, or one definition alone. Empty when there is none.
 */
export function readMcpSettings(text: string): McpDraft[] {
  let data: unknown;
  try { data = JSON.parse(text); } catch {
    // Guides often print only `"name": {…}`.
    try { data = JSON.parse(`{${text}}`); } catch { return []; }
  }
  if (!isObject(data)) return [];
  const named = [data.mcpServers, data.servers, data.mcp, data].find(isObject)!;
  const entries = isServer(named) ? [['', named] as const] : Object.entries(named);
  return entries.flatMap(([name, entry]) => {
    if (!isObject(entry) || !isServer(entry)) return [];
    const url = entry.url ?? entry.serverUrl ?? entry.httpUrl;
    const id = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
    if (typeof url === 'string') {
      const headers = pairsOf(entry.headers);
      return [newDraft({ name: id, transport: entry.type === 'sse' || entry.transport === 'sse' ? 'sse' : 'http', url, ...(headers.length ? { headers } : {}) })];
    }
    const words = [entry.command, entry.args].flat().filter(word => word !== undefined).map(String);
    const env = pairsOf(entry.env ?? entry.environment);
    return [newDraft({ name: id, transport: 'stdio', commandLine: joinCommandLine(words), ...(env.length ? { env } : {}) })];
  });
}
const isServer = (value: Record<string, unknown>) =>
  [value.url, value.serverUrl, value.httpUrl, value.command].some(field => typeof field === 'string' || Array.isArray(field));

/** Why a server is missing somewhere. The codes come from the host (agent-manager: account-mcp-servers.ts, mcp-check.ts) or from the check itself. */
export function mcpReason(code: string | null | undefined, detail?: string | null): string {
  const reason = mcpReasons()[code ?? ''] ?? t('the check did not finish');
  return detail ? `${reason} (${detail})` : reason;
}
const mcpReasons = (): Record<string, string> => ({
  timeout: t('no answer'),
  unauthorized: t('the login was refused'),
  http_error: t('the address answered with an error'),
  unreachable: t('the address cannot be reached'),
  not_mcp: t('the address is not an MCP server'),
  command_not_found: t('the command is not installed'),
  exited: t('the command ended'),
  logins_unavailable: t('the host could not fetch it from AWB'),
  not_delivered: t('the host did not get it from AWB'),
  sse_unsupported: t('this CLI cannot use SSE servers'),
});

/** The note a session shows about servers that did not connect at its start (agent-manager: agent-session-runner.ts), or null. */
export function missingMcpText(payload: Record<string, unknown>): string | null {
  if (payload.code !== 'mcp_servers_missing' || !Array.isArray(payload.servers)) return null;
  const list = payload.servers.filter(isObject).map(({ name, code, detail }) => `${name} — ${mcpReason(String(code), detail ? String(detail) : null)}`);
  return t('MCP servers that did not connect when this session started: {0}', { 0: list.join(', ') });
}

export interface McpCheckSummary {
  ok: string[];
  /** Hosts with the same reason share a line. */
  failed: { hosts: string[]; reason: string }[];
  offline: string[];
  outdated: string[];
  tools: string[];
}

export function summarizeCheck(hosts: SessionMcpHostCheck[]): McpCheckSummary {
  const named = (status: SessionMcpHostCheck['status']) => hosts.filter(host => host.status === status).map(host => host.host);
  const failed = new Map<string, string[]>();
  for (const host of hosts) {
    if (host.status !== 'failed') continue;
    const reason = mcpReason(host.code, host.detail);
    failed.set(reason, [...failed.get(reason) ?? [], host.host]);
  }
  return {
    ok: named('ok'), offline: named('offline'), outdated: named('update_needed'),
    failed: [...failed].map(([reason, names]) => ({ hosts: names, reason })),
    tools: [...new Set(hosts.flatMap(host => host.tools))],
  };
}

/** An answer of the server in the reader's language. Its own text names the header or variable it is about. */
export function mcpInputError(error: unknown): string {
  const { code, body, message } = error as { code?: string; body?: { field?: string | null }; message?: string };
  const field = { 0: body?.field || t('(no name)') };
  switch (code) {
    case 'name_invalid': return t('A name has only letters, digits, - and _, and at most 32 characters.');
    case 'name_reserved': return t('AWB or a CLI already uses this name. Choose another one.');
    case 'name_taken': return t('There is already an MCP server with this name.');
    case 'url_invalid': return t('Enter an address that starts with https:// or http://.');
    case 'url_has_login': return t('Put the login in a header, not in the address.');
    case 'header_invalid': return t('“{0}” is not a header name.', field);
    case 'header_reserved': return t('The CLI sets the header {0} itself. Remove it here.', field);
    case 'env_invalid': return t('“{0}” is not a variable name.', field);
    case 'name_twice': return t('{0} is listed twice.', field);
    case 'value_required': return t('Enter the value of {0}.', field);
    case 'value_moved': return t('The address now leads to another site. Enter the value of {0} again.', field);
    case 'value_invalid': return t('The value of {0} is too long or has characters that cannot be used.', field);
    case 'placeholder': return t('Enter the value itself. A placeholder such as ${NAME} is not filled in here.');
    case 'command_required': return t('Enter the command that starts the MCP server.');
    case 'command_invalid': return t('The command is too long or has a line break.');
    case 'hosts_required': return t('Choose at least one host.');
    case 'limit_reached': return t('An account can have at most 30 MCP servers.');
    case 'not_found':
    case 'turned_off':
    case 'host_unknown': return t('This was changed somewhere else in the meantime. Reload the page.');
    default: return message || t('Unknown error');
  }
}
