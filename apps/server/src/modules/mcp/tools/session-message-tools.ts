import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SESSION_MESSAGE_MAX_CHARS } from '../../agent-sessions/session-messages.service';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

const SESSION_TOOL_AUTH = 'Requires a full-scope Host key or an account app with awb.manage and an owner with agent_sessions.use. Only sessions on the selected account’s Hosts are available.';
const SESSION_READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

async function directory(ctx: ToolContext, run: (svc: NonNullable<ToolContext['sessionDirectoryService']>) => Promise<unknown>) {
  if (!ctx.sessionDirectoryService) return err('Finding sessions requires the NestJS-integrated AWB server.');
  try {
    return ok(await run(ctx.sessionDirectoryService));
  } catch (e: any) {
    return err(e?.message || 'Session lookup failed', { code: e?.code, status: e?.status });
  }
}

const SESSION_CREDENTIAL_ARG = z.string().trim().min(1).max(256).optional()
  .describe('Credential ID or exact, unique name for this session only. See get_session_info.credential_candidates. Operators need a user-started turn. Never supply a key or token.');
const SESSION_MODEL_ARG = z.string().trim().min(1).max(120).optional()
  .describe('Model value or display name from the session\'s choices, e.g. "fable" or "Fable 5.2".');
const SESSION_EFFORT_ARG = z.string().trim().min(1).max(40).optional()
  .describe('Effort value or display name from the session\'s choices, e.g. "high" or "max".');

export function registerSessionMessageTools(server: McpServer, ctx: ToolContext): void {
  server.tool(
    'list_session_hosts',
    'List the Runtime Hosts of your account for native CLI sessions: manager_id, name, online, session CLIs, last_seen_at, and registered project folders. ' +
    `Use the manager_id with list_session_folders, list_sessions, open_session or send_session_message. ${SESSION_TOOL_AUTH} Read-only.`,
    {},
    SESSION_READ_ANNOTATIONS,
    async (_args, extra) => directory(ctx, svc => svc.listHosts(getCallerAgent(extra))),
  );
  server.tool(
    'list_session_folders',
    'List working folders that have native CLI sessions, plus registered project folders, per Host: path, project, session count, running count, CLIs, last_used_at. ' +
    `Pass a path to list_sessions (cwd) or open_session (cwd). Asks each connected Host; offline Hosts are skipped. ${SESSION_TOOL_AUTH} Read-only.`,
    {
      manager_id: z.string().uuid().optional().describe('One Host; default: every connected Host of your account.'),
      cli: z.string().trim().min(1).max(40).optional().describe('One CLI, e.g. codex or claude.'),
    },
    SESSION_READ_ANNOTATIONS,
    async (args, extra) => directory(ctx, svc => svc.listFolders(getCallerAgent(extra), args)),
  );
  server.tool(
    'list_sessions',
    'Find native CLI sessions (including ones started in a terminal) on connected Hosts, newest first: address (manager_id, cli, session_id), title, cwd, created_at, last_used_at, status, model, effort, mode, context_tokens, opened_in_awb. ' +
    'Status is the live process state, or not_running/idle. model/effort/mode come from the running process or AWB launch settings; details=true also reads them from each session\'s native record. ' +
    'context_tokens is the input size of the session\'s latest model call (tokens now in its context); omitted when unknown. ' +
    `send_session_message opens a listed session that is not running. Use get_session_info for one session. ${SESSION_TOOL_AUTH} Read-only.`,
    {
      manager_id: z.string().uuid().optional().describe('One Host; default: every connected Host.'),
      cli: z.string().trim().min(1).max(40).optional().describe('One CLI, e.g. codex or claude.'),
      cwd: z.string().trim().min(1).max(1024).optional().describe('Working folder; includes sessions in its subfolders.'),
      query: z.string().trim().min(1).max(200).optional().describe('Case-insensitive text in title, session ID or cwd.'),
      active_within_hours: z.number().positive().max(24 * 365).optional().describe('Only sessions used within this many hours.'),
      running_only: z.boolean().optional().describe('Only sessions with a live process.'),
      opened_in_awb: z.boolean().optional().describe('Filter by whether this account opened the session in AWB.'),
      cursor: z.string().min(1).max(1024).optional().describe('Pass next_cursor with the same filters to read the next page.'),
      details: z.boolean().optional().describe('Read model/effort/mode from native records for up to 20 results (slower).'),
      limit: z.number().int().min(1).max(200).optional().describe('Default 30.'),
    },
    SESSION_READ_ANNOTATIONS,
    async (args, extra) => directory(ctx, svc => svc.listSessions(getCallerAgent(extra), args)),
  );
  server.tool(
    'get_session_info',
    'Describe one native CLI session: Host, CLI, title, cwd, created_at, last_used_at, status, ' +
    'context_tokens (input size of its latest model call; omitted when unknown), model/effort/mode with their source ' +
    '(live process, native record of the last turn, or AWB launch setting), the raw native record (CLI version, git branch, sandbox), ' +
    `and AWB state (first opened in AWB, selected credential, launch config) and compatible credential_candidates (ID, name, provider and scope only). Does not read the transcript or take over the session. ${SESSION_TOOL_AUTH}`,
    {
      session_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/).describe('Native session ID.'),
      manager_id: z.string().uuid().optional().describe('Host UUID; needed when the ID is not unique.'),
      cli: z.string().trim().min(1).max(40).optional().describe('CLI; needed when the ID is not unique.'),
    },
    SESSION_READ_ANNOTATIONS,
    async (args, extra) => directory(ctx, svc => svc.getSessionInfo(getCallerAgent(extra), args)),
  );
  server.tool(
    'open_session',
    `Create a native CLI session with cwd, or resume with session_id. Uses saved CLI settings; credential, model and effort, when given, apply to this session only (as update_session_settings). Returns the session address and UI path. Then use send_session_message. Operators may open sessions too; what they may send is decided by send_session_message. ${SESSION_TOOL_AUTH}`,
    {
      manager_id: z.string().uuid().optional().describe('Target Host UUID from list_session_hosts. Required for account apps; defaults to the calling Host for native callers.'),
      cli: z.string().trim().min(1).max(40).describe('Installed session CLI, e.g. codex or claude.'),
      session_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/).optional().describe('Native session ID to resume; omit to create.'),
      cwd: z.string().trim().min(1).max(1024).optional().describe('Working directory on the Host. Required for a new session.'),
      title: z.string().trim().max(200).optional().describe('Title for a new session.'),
      model: SESSION_MODEL_ARG,
      effort: SESSION_EFFORT_ARG,
      credential: SESSION_CREDENTIAL_ARG,
    },
    async (args, extra) => {
      if (!ctx.sessionOpenService) return err('Opening sessions requires the NestJS-integrated AWB server.');
      try {
        return ok(await ctx.sessionOpenService.open(getCallerAgent(extra), args));
      } catch (e: any) {
        return err(e?.message || 'Opening session failed', { code: e?.code, status: e?.status });
      }
    },
  );
  server.tool(
    'update_session_settings',
    `Change a native CLI session's credential, model or reasoning effort, for that session only (saved defaults stay). Same path as the session screen; a stopped session is started to apply it. Values match the offered choices by value or display name; an unknown value returns the choices. Changing the login reopens an idle session. Cannot change permission mode or prompts. ${SESSION_TOOL_AUTH}`,
    {
      session_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/).describe('Native session ID.'),
      cli: z.string().trim().min(1).max(40).describe('CLI of the session, e.g. claude or codex.'),
      manager_id: z.string().uuid().optional().describe('Host UUID of the session; defaults to the calling Host for native callers.'),
      model: SESSION_MODEL_ARG,
      effort: SESSION_EFFORT_ARG,
      credential: SESSION_CREDENTIAL_ARG,
    },
    async (args, extra) => {
      if (!ctx.sessionOpenService) return err('Changing session settings requires the NestJS-integrated AWB server.');
      try {
        return ok(await ctx.sessionOpenService.settings(getCallerAgent(extra), args));
      } catch (e: any) {
        return err(e?.message || 'Changing session settings failed', { code: e?.code, status: e?.status });
      }
    },
  );
  server.tool(
    'send_session_message',
    'Message an existing native session, preserving its context. Available to authorized account apps and AWB native senders. ' +
    'The target is any session on your account\'s connected Hosts (find it with list_sessions), including ones never opened in AWB: ' +
    'if it is not running, AWB opens it first (waits up to 30s; open failures and open_timeout are returned and nothing is sent). ' +
    'Busy recipients receive steering or a queued prompt. Includes your address for replies. ' +
    'After submitted, use get_session_messages to read the reply. No human approval is granted. Self-messages and chains beyond 3 messages are blocked. ' +
    'Operators: it goes out at once as your delegated task (first line names you and how it was sent; a busy session gets it when its turn ends, ' +
    'status "queued"), and when that turn finishes, fails or waits for a decision the result returns to you as a work report. ' +
    'Allowed in a turn the user started (work the user asked you for, via "direct"). In a turn the user did not start — an AWB work report, a host check, ' +
    'a message from a connected app or another session — it is allowed only while your own session runs in a no-approval permission mode ' +
    '(Claude bypassPermissions, Codex agent-full-access): it is then sent without user approval and recorded as an automatic send (via "auto", ' +
    'listed by list_session_prompt_proposals). In any other mode it is refused there (operator_requires_proposal) — use propose_session_prompt. ' +
    'Even in a no-approval mode, propose rather than send work that is hard to undo (deleting, merging, deploying, restarting, changing permissions or keys) ' +
    'when the user did not ask for it in this turn. Automatic sends chain at most 3 deep without new user input (message_chain_limit). ' +
    'This covers sending work only: answering another session\'s permission request or question still needs a user turn.',
    {
      session_id: z.string().trim().min(1).describe('Full native session ID, not an rt- key or MCP transport ID.'),
      content: z.string().min(1).max(SESSION_MESSAGE_MAX_CHARS).describe('Message text.'),
      manager_id: z.string().uuid().optional().describe('Host UUID to disambiguate the session ID.'),
      cli: z.string().trim().min(1).optional().describe('CLI (codex, claude, etc.) to disambiguate the session ID.'),
    },
    async (args, extra) => {
      if (!ctx.sessionMessagesService) return err('Session messages require the NestJS-integrated AWB server.');
      try {
        return ok(await ctx.sessionMessagesService.send(getCallerAgent(extra), args));
      } catch (e: any) {
        return err(e?.message || 'Session message failed', { code: e?.code, status: e?.status });
      }
    },
  );
  server.tool(
    'get_session_messages',
    `Read user messages and assistant replies in a native CLI session, oldest first within the page. The first page is the latest. After send_session_message, read again while the session is busy. Use next_before to fetch older pages. ${SESSION_TOOL_AUTH}`,
    {
      session_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/),
      manager_id: z.string().uuid().optional(),
      cli: z.string().trim().min(1).max(40).optional(),
      before: z.string().min(1).max(512).optional().describe('Opaque next_before cursor from the previous page.'),
      limit: z.number().int().min(1).max(200).optional().describe('Return only this many of the most recent messages on the page.'),
    },
    SESSION_READ_ANNOTATIONS,
    async (args, extra) => {
      if (!ctx.sessionMessagesService) return err('Session messages require the NestJS-integrated AWB server.');
      try { return ok(await ctx.sessionMessagesService.history(getCallerAgent(extra), args)); }
      catch (e: any) { return err(e?.message || 'Reading messages failed', { code: e?.code, status: e?.status }); }
    },
  );
}
