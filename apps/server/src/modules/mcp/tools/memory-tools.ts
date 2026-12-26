import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PERMISSIONS } from '../../../common/types/permissions';
import { normalizeAgentAccountId } from '../../../common/agent-account-scope';
import { MemoryEntry } from '../../../entities/MemoryEntry';
import { Project } from '../../../entities/Project';
import { RuntimeHost } from '../../../entities/RuntimeHost';
import { Ticket } from '../../../entities/Ticket';
import { resolveSessionCaller, type SessionCaller } from '../../agent-sessions/session-caller';
import { applicableMemory } from '../../memory/memory-index';
import { MemoryError, folderChosen, summarize, type MemoryService, type MemoryVersionSummary } from '../../memory/memory.service';
import type { MemorySyncService } from '../../memory/memory-sync.service';
import { resolveCallerIdentityRow } from '../shared/authz';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

const OWNER_RULE = 'Caller: an AWB native session on your Runtime Host, acting as the account owner, who needs Manage Agents. Ticket runs use propose_memory_change.';
const SCOPE = z.enum(['shared', 'project', 'host', 'local']);
const SCOPE_HELP = 'shared = every host and project; project = that project on every host (project_id); host = every folder on that host (host_id); local = one folder on one host (host_id + project_id, or host_id + folder).';

const targetArgs = {
  scope: SCOPE.describe(SCOPE_HELP),
  project_id: z.string().optional().describe('Project id (list_projects).'),
  host_id: z.string().optional().describe('Runtime Host id or name.'),
  folder: z.string().optional().describe('Absolute folder path on that host — only for a local entry outside any project.'),
};

/**
 * AWB 메모리 도구(docs/memory.md "MCP").
 *
 *   읽기(list_memory · get_memory)   — 그 계정의 에이전트 누구나. 계정은 get_knowledge 와 같은 순서로 정한다.
 *   쓰기(save · delete · restore · resolve · review · sync · folder)와 상태 · 기록 — 소유자의 네이티브 세션만(save_skill 과 같은 경계).
 *   propose_memory_change            — 티켓 런. 소유자가 승인해야 항목이 바뀐다.
 *
 * 공용 메모리는 모든 에이전트의 프롬프트에 들어가므로 쓰기 경계를 skill 카탈로그보다 넓히지 않는다.
 */
export function registerMemoryTools(server: McpServer, ctx: ToolContext): void {
  const fail = (error: any) => err(error?.message || 'Memory request failed.', { code: error?.code, status: error?.status, ...(error?.detail ? { detail: error.detail } : {}) });

  async function owner(extra: unknown, operation: (who: SessionCaller, memory: MemoryService, sync: MemorySyncService) => Promise<unknown>) {
    const caller = getCallerAgent(extra as any);
    if (!ctx.memoryService || !ctx.memorySyncService || !ctx.sessionDirectoryService) return err('Memory tools require the integrated AWB server.');
    if (caller?.source !== 'db' || !caller.agentSessionId) {
      return err('Use an AWB native session on your Runtime Host.', { code: 'native_session_required' });
    }
    try {
      const who = await resolveSessionCaller(ctx.dataSource, caller, [PERMISSIONS.MANAGE_AGENTS]);
      await ctx.sessionDirectoryService.requireNativeExecution(who, caller.agentSessionId);
      return ok(await operation(who, ctx.memoryService, ctx.memorySyncService));
    } catch (error: any) {
      return fail(error);
    }
  }

  /** 읽는 쪽의 계정과 맥락 — 티켓 → 프로젝트 → 키의 계정 → 세션의 실행 계정. */
  async function reader(extra: unknown, args: { ticket_id?: string; project_id?: string; folder?: string }) {
    const caller = getCallerAgent(extra as any);
    if (!caller) throw new MemoryError(401, 'unauthorized', 'This tool requires an authenticated AWB MCP session.');
    const bound = caller.accountId || null;
    const ticketId = args.ticket_id || caller.subagentTicketId || null;
    let accountId: string | null = null;
    let projectId: string | null = null;
    if (ticketId) {
      const ticket = await ctx.dataSource.getRepository(Ticket).findOne({ where: { id: ticketId }, select: ['id', 'account_id', 'project_id'] });
      if (!ticket) throw new MemoryError(404, 'ticket_not_found', `Ticket ${ticketId} not found.`);
      accountId = ticket.account_id;
      projectId = ticket.project_id || null;
    }
    if (!accountId) accountId = bound;
    if (!accountId && caller.agentSessionId && caller.agentId) {
      const execution = await ctx.dataSource.getRepository('AgentSessionExecution').findOne({
        where: { manager_id: caller.agentId, session_id: caller.agentSessionId }, select: ['account_id'],
      }) as { account_id?: string } | null;
      accountId = execution?.account_id || null;
    }
    if (!accountId) throw new MemoryError(400, 'account_unknown', 'Cannot tell which account this is for — pass ticket_id.');
    if (bound && accountId !== bound) throw new MemoryError(403, 'account_access_denied', 'This API key is bound to a different account.');
    if (args.project_id) projectId = (await project(accountId, args.project_id)) || projectId;
    const host = caller.agentId
      ? await ctx.dataSource.getRepository(RuntimeHost).findOne({ where: { id: caller.agentId, account_id: accountId }, select: ['id'] }).catch(() => null)
      : null;
    return { accountId, projectId, hostId: host?.id ?? null, folder: args.folder || null };
  }

  /** `project_id` 는 등록 단계의 소유권 검사(tool-ownership.ts)가 이미 이 계정의 프로젝트인지 본다 — 여기는 값만 다듬는다. */
  async function project(accountId: string, ref: string | undefined): Promise<string> {
    const value = String(ref || '').trim();
    if (!value) return '';
    if (!(await ctx.dataSource.getRepository(Project).existsBy({ id: value, account_id: accountId }))) {
      throw new MemoryError(404, 'project_not_found', 'That project is not in this account.');
    }
    return value;
  }

  async function host(accountId: string, ref: string | undefined): Promise<string> {
    const value = String(ref || '').trim();
    if (!value) return '';
    const repo = ctx.dataSource.getRepository(RuntimeHost);
    const byId = /^[0-9a-f-]{36}$/i.test(value) ? await repo.findOne({ where: { id: value, account_id: accountId }, select: ['id'] }) : null;
    if (byId) return byId.id;
    const named = (await repo.find({ where: { account_id: accountId }, select: ['id', 'name', 'hostname'] }))
      .filter((h) => [h.name, h.hostname].some((n) => String(n || '').toLowerCase() === value.toLowerCase()));
    if (named.length === 1) return named[0].id;
    throw new MemoryError(404, 'host_not_found', named.length ? `More than one Runtime Host is named "${value}" — pass its id.` : `No Runtime Host "${value}" in this account.`);
  }

  async function target(accountId: string, args: { scope?: string; project_id?: string; host_id?: string; folder?: string }) {
    return { scope: args.scope, project_id: await project(accountId, args.project_id), host_id: await host(accountId, args.host_id), folder: args.folder || '' };
  }

  async function names(accountId: string): Promise<{ projects: Map<string, string>; hosts: Map<string, string> }> {
    const [projects, hosts] = await Promise.all([
      ctx.dataSource.getRepository(Project).find({ where: { account_id: accountId }, select: ['id', 'name'] }),
      ctx.dataSource.getRepository(RuntimeHost).find({ where: { account_id: accountId }, select: ['id', 'name', 'hostname'] }),
    ]);
    return { projects: new Map(projects.map((p) => [p.id, p.name])), hosts: new Map(hosts.map((h) => [h.id, h.name || h.hostname])) };
  }

  function line(entry: MemoryEntry, labels: { projects: Map<string, string>; hosts: Map<string, string> }) {
    return {
      id: entry.id,
      name: entry.name,
      scope: entry.scope,
      ...(entry.project_id ? { project: labels.projects.get(entry.project_id) || entry.project_id } : {}),
      ...(entry.host_id ? { host: labels.hosts.get(entry.host_id) || entry.host_id } : {}),
      ...(entry.folder ? { folder: entry.folder } : {}),
      description: entry.description,
      type: entry.type || undefined,
      updated_at: entry.updated_at,
    };
  }

  const readArgs = {
    ticket_id: z.string().optional().describe('Ticket you are working on — adds its project.'),
    project_id: z.string().optional().describe('Project you are working in.'),
    folder: z.string().optional().describe('Your working folder, when it is not a project folder.'),
  };

  server.tool(
    'list_memory',
    'List AWB memory: topical notes earlier work left (name, one-line description, scope). By default only what applies to you here — shared, your project, your host. all=true lists every entry of the account. No bodies; read one with get_memory. Read-only.',
    {
      ...readArgs,
      all: z.boolean().optional().describe('Every entry of the account, not only the ones that apply here.'),
      scope: SCOPE.optional().describe('With all=true: only this scope.'),
      query: z.string().max(200).optional().describe('Only entries whose name or description contains this text.'),
    },
    async (args, extra) => {
      try {
        if (!ctx.memoryService) return err('Memory tools require the integrated AWB server.');
        const who = await reader(extra, args);
        let entries = args.all
          ? await ctx.memoryService.list(who.accountId, { scope: args.scope })
          : await applicableMemory(ctx.dataSource, who);
        const q = (args.query || '').trim().toLowerCase();
        if (q) entries = entries.filter((e) => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q));
        const labels = await names(who.accountId);
        return ok({ account_id: who.accountId, count: entries.length, entries: entries.map((e) => line(e, labels)) });
      } catch (error: any) {
        return fail(error);
      }
    },
  );

  server.tool(
    'get_memory',
    'Read one AWB memory entry in full by name (or id). Looks among the entries that apply to you here first — a narrower scope wins over a wider one of the same name — then across the account. Read-only.',
    {
      name: z.string().max(120).optional().describe('Entry name from list_memory, get_knowledge or your work order.'),
      id: z.string().optional().describe('Entry id — use it when several scopes hold the same name.'),
      ...readArgs,
    },
    async (args, extra) => {
      try {
        if (!ctx.memoryService) return err('Memory tools require the integrated AWB server.');
        const who = await reader(extra, args);
        let entry: MemoryEntry | null = null;
        if (args.id) {
          entry = await ctx.memoryService.get(who.accountId, args.id);
        } else {
          const name = String(args.name || '').trim().replace(/\.md$/i, '');
          if (!name) return err('Pass name or id.');
          entry = (await applicableMemory(ctx.dataSource, who)).find((e) => e.name === name) ?? null;
          if (!entry) {
            const all = await ctx.memoryService.findByName(who.accountId, name);
            if (all.length > 1) {
              const labels = await names(who.accountId);
              return err(`"${name}" exists in ${all.length} scopes — pass the id.`, { code: 'memory_ambiguous', candidates: all.map((e) => line(e, labels)) });
            }
            entry = all[0] ?? null;
          }
          // 이름을 바꿨거나 다른 항목에 합친 이름 — 오래된 [[링크]] 도 닿게 한다.
          if (!entry) {
            const next = (await ctx.memoryService.ledger(who.accountId)).successors(name);
            if (next.length === 1) entry = await ctx.memoryService.get(who.accountId, next[0]);
          }
          if (!entry) return err(`No memory entry "${name}".`, { code: 'memory_not_found' });
        }
        const labels = await names(who.accountId);
        return ok({
          ...line(entry, labels),
          ...(entry.source_host_id ? { written_on: labels.hosts.get(entry.source_host_id) || entry.source_host_id } : {}),
          source: entry.source,
          filed_because: entry.scope_reason,
          body: entry.body,
        });
      } catch (error: any) {
        return fail(error);
      }
    },
  );

  server.tool(
    'save_memory',
    `Create or update an AWB memory entry; AWB then copies it into the auto memory of every host it applies to. Pass id to change an existing entry (including its name or scope — that moves it); without id the entry is found by scope + name. Omitted fields keep their value on update. ${SCOPE_HELP} Refuses text that holds a password, token or key. ${OWNER_RULE}`,
    {
      id: z.string().optional(),
      name: z.string().min(1).max(100).describe('File-name-safe: letters, digits, dots, dashes, underscores.'),
      ...targetArgs,
      scope: SCOPE.optional().describe(`${SCOPE_HELP} Required for a new entry.`),
      description: z.string().max(300).optional().describe('One line saying when the entry matters.'),
      hook: z.string().max(500).optional().describe('The line every session sees in MEMORY.md, when it should say more than the description. Empty = use the description.'),
      type: z.enum(['user', 'feedback', 'project', 'reference']).optional(),
      body: z.string().optional().describe('Markdown, max 64 KiB. Required for a new entry. Copies are read on other hosts: name the host a path or an install belongs to.'),
      reason: z.string().max(500).optional().describe('Why — shown in the entry\'s history.'),
    },
    async (args, extra) => owner(extra, async (who, memory) => {
      const scoped = args.scope ? await target(who.accountId, args) : {};
      const saved = await memory.save(who.accountId, {
        ...(args.id ? { id: args.id } : {}), name: args.name, ...scoped,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.hook !== undefined ? { hook: args.hook } : {}),
        ...(args.type !== undefined ? { type: args.type } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
      }, { by: who.owner.id, source: 'mcp' }, { note: args.reason });
      return { action: saved.created ? 'created' : saved.changed ? 'updated' : 'unchanged', entry: summarize(saved.entry) };
    }),
  );

  server.tool(
    'delete_memory',
    `Delete an AWB memory entry by id, or by scope + name. AWB then removes its copy from every host — only that file; a copy edited on a host since is kept and listed for review. To merge entries, first save the combined text in one of them, then delete each other one with replaced_by: links to it are pointed at the merged entry. The text stays in the history and can be restored. ${OWNER_RULE}`,
    {
      id: z.string().optional(),
      name: z.string().max(100).optional(),
      scope: SCOPE.optional(),
      project_id: targetArgs.project_id,
      host_id: targetArgs.host_id,
      folder: targetArgs.folder,
      replaced_by: z.string().optional().describe('Id of the entry that now holds this one\'s content.'),
      reason: z.string().max(500).optional().describe('Why — shown in the history.'),
    },
    async (args, extra) => owner(extra, async (who, memory) => {
      let id = args.id || '';
      if (!id) {
        if (!args.name || !args.scope) throw new MemoryError(400, 'target_required', 'Pass id, or scope and name.');
        const found = await memory.findAt(who.accountId, await memory.resolveTarget(who.accountId, await target(who.accountId, args)), args.name.replace(/\.md$/i, ''));
        if (!found) throw new MemoryError(404, 'memory_not_found', `"${args.name}" does not exist in that scope.`);
        id = found.id;
      }
      const { entry, linked_from } = await memory.remove(who.accountId, id, { by: who.owner.id, source: 'mcp' }, { replaced_by: args.replaced_by, note: args.reason });
      return { deleted: { id: entry.id, name: entry.name, scope: entry.scope }, ...(linked_from.length ? { still_linked_from: linked_from } : {}) };
    }),
  );

  server.tool(
    'get_memory_history',
    `Show what changed in AWB memory, newest first: when each entry was filed, edited, moved to another scope, merged or deleted, by whom or on which host, and why it got its scope. Pass id (or name) for one entry — deleted ones too; without either, the latest changes of the account. No bodies unless version_id is given. ${OWNER_RULE}`,
    {
      id: z.string().optional().describe('Entry id.'),
      name: z.string().max(100).optional().describe('Entry name, when it is unique in the account.'),
      version_id: z.string().optional().describe('Read this one version in full.'),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async (args, extra) => owner(extra, async (who, memory) => {
      const labels = await names(who.accountId);
      const row = (v: MemoryVersionSummary) => ({
        version_id: v.id, entry_id: v.entry_id, at: v.created_at, action: v.action, name: v.name, scope: v.scope,
        project: v.project_id ? labels.projects.get(v.project_id) || v.project_id : undefined,
        host: v.host_id ? labels.hosts.get(v.host_id) || v.host_id : undefined,
        filed_because: v.scope_reason || undefined, detail: v.scope_detail || undefined,
        source: v.source, on: v.source_host_id ? labels.hosts.get(v.source_host_id) || v.source_host_id : undefined, note: v.note || undefined, body_bytes: v.body_bytes,
      });
      if (args.version_id) {
        const v = await memory.version(who.accountId, args.version_id);
        return { ...row({ ...v, body_bytes: Buffer.byteLength(v.body, 'utf8') }), description: v.description, body: v.body };
      }
      let entryId = args.id || '';
      if (!entryId && args.name) {
        const found = await memory.findByName(who.accountId, args.name.replace(/\.md$/i, ''));
        if (found.length > 1) throw new MemoryError(400, 'memory_ambiguous', `"${args.name}" exists in ${found.length} scopes — pass the id.`);
        if (!found.length) throw new MemoryError(404, 'memory_not_found', `No memory entry "${args.name}". Call without a name to find deleted ones.`);
        entryId = found[0].id;
      }
      return { versions: (await memory.history(who.accountId, { entry_id: entryId || undefined, limit: args.limit || 50 })).map(row) };
    }),
  );

  server.tool(
    'restore_memory_version',
    `Put an entry back to an earlier version from get_memory_history — its text and its scope. Restoring a deleted entry brings it back. The current state stays in the history. ${OWNER_RULE}`,
    { version_id: z.string().min(1) },
    async ({ version_id }, extra) => owner(extra, async (who, memory) => ({ restored: summarize(await memory.restore(who.accountId, version_id, { by: who.owner.id, source: 'restore' })) })),
  );

  server.tool(
    'get_memory_status',
    `Show how AWB memory stands — which folders copying is on for, and per Runtime Host the last sync, the folders that receive memory with their MEMORY.md size (Claude reads only the first 200 lines or 25 KB), files AWB did not take because they hold a secret — plus the items waiting for a decision and pending proposals. ${OWNER_RULE}`,
    {},
    async (_args, extra) => owner(extra, async (who, memory, sync) => {
      const [hosts, issues, proposals, folders, labels, setting, others] = await Promise.all([
        sync.status(who.accountId), memory.listIssues(who.accountId), memory.listProposals(who.accountId, 'pending'), memory.listFolders(who.accountId), names(who.accountId),
        memory.syncSetting(who.accountId), sync.otherFolders(who.accountId),
      ]);
      return {
        copying: {
          mode: setting.mode, projects: setting.project_ids.map((id) => labels.projects.get(id) || id),
          other_folders: others.map((f) => ({ host: labels.hosts.get(f.host_id) || f.host_id, path: f.path, label: f.label, on: folderChosen(setting, f, null) })),
          paused_hosts: setting.paused_hosts.map((id) => labels.hosts.get(id) || id),
          paused_folders: setting.paused_folders.map((f) => ({ host: labels.hosts.get(f.host_id) || f.host_id, path: f.path })),
        },
        hosts,
        registered_folders: folders.map((f) => ({ id: f.id, host: labels.hosts.get(f.host_id) || f.host_id, path: f.path, label: f.label })),
        issues: issues.map((i) => ({
          id: i.id, kind: i.kind, name: i.name, host: labels.hosts.get(i.host_id) || i.host_id, folder: i.folder, path: i.path,
          status: i.status, detail: i.detail || undefined, host_modified: i.host_side?.mtime || undefined,
        })),
        proposals: proposals.map((p) => ({ id: p.id, action: p.action, name: p.name, scope: p.scope, description: p.description, reason: p.reason, created_at: p.created_at })),
      };
    }),
  );

  server.tool(
    'resolve_memory_issue',
    `Settle one item from get_memory_status. keep "awb" leaves AWB's text (the host file is replaced, or removed if AWB no longer has the entry); keep "host" takes the host file's text into AWB (for a file deleted on the host: deletes the entry everywhere); keep "ignore" leaves both as they are and stops listing it. Applied on that host's next sync. ${OWNER_RULE}`,
    { issue_id: z.string().min(1), keep: z.enum(['awb', 'host', 'ignore']) },
    async ({ issue_id, keep }, extra) => owner(extra, async (who, memory) => {
      const issue = await memory.resolveIssue(who.accountId, issue_id, keep, who.owner.id);
      return { id: issue.id, kind: issue.kind, name: issue.name, status: issue.status, resolution: issue.resolution };
    }),
  );

  server.tool(
    'review_memory_proposal',
    `Approve or reject a pending memory proposal from a ticket run. Approving applies it (creates, updates or deletes the entry). ${OWNER_RULE}`,
    { proposal_id: z.string().min(1), approve: z.boolean(), note: z.string().max(2000).optional() },
    async ({ proposal_id, approve, note }, extra) => owner(extra, async (who, memory) => {
      const reviewed = await memory.reviewProposal(who.accountId, proposal_id, approve, who.owner.id, note);
      return { proposal: { id: reviewed.proposal.id, status: reviewed.proposal.status }, entry: reviewed.entry ? summarize(reviewed.entry) : null };
    }),
  );

  server.tool(
    'sync_memory',
    `Copy AWB memory to the hosts now and take in what their CLIs wrote, instead of waiting for the automatic pass. Omit host_id for every connected host. ${OWNER_RULE}`,
    { host_id: z.string().optional().describe('Runtime Host id or name.') },
    async ({ host_id }, extra) => owner(extra, async (who, _memory, sync) => ({
      results: await sync.syncNow(who.accountId, (await host(who.accountId, host_id)) || undefined),
    })),
  );

  server.tool(
    'set_memory_sync',
    `Turn the automatic copying between AWB memory and the hosts' CLI memory on or off. projects = only the folders of the given projects; all = every project folder, operator folder and registered folder, new ones included as they are added; off = nothing is read from or written to any host (files already there stay). Arguments you omit keep their current value. ${OWNER_RULE}`,
    {
      mode: z.enum(['off', 'projects', 'all']).optional(),
      project_ids: z.array(z.string()).max(200).optional().describe('With mode=projects: project ids (list_projects).'),
      other_folders: z.array(z.object({ host_id: z.string().min(1), path: z.string().min(1).max(1024) })).max(200).optional()
        .describe('With mode=projects: the operator folders and registered folders to include (listed by get_memory_status). host_id takes an id or a name. [] = none.'),
      paused_hosts: z.array(z.string()).max(200).optional().describe('Runtime Host ids or names to leave alone whatever the mode — neither read nor changed. [] resumes all.'),
      paused_folders: z.array(z.object({ host_id: z.string().min(1), path: z.string().min(1).max(1024) })).max(200).optional()
        .describe('Single folders to leave alone whatever the mode, e.g. one work folder while mode=all covers the rest. host_id takes an id or a name. [] resumes all.'),
    },
    async ({ mode, project_ids, other_folders, paused_hosts, paused_folders }, extra) => owner(extra, async (who, memory) => {
      const refs = (folders?: Array<{ host_id: string; path: string }>) => folders && Promise.all(folders.map(async (f) => ({ host_id: await host(who.accountId, f.host_id), path: f.path })));
      return {
        copying: await memory.setSyncSetting(who.accountId, {
          mode, project_ids,
          other_folders: await refs(other_folders),
          paused_hosts: paused_hosts && await Promise.all(paused_hosts.map((id) => host(who.accountId, id))),
          paused_folders: await refs(paused_folders),
        }),
      };
    }),
  );

  server.tool(
    'set_memory_folder',
    `Register (or with remove=true unregister) a work folder that is not a project folder so sessions there get shared and host memory, and what their CLI writes is kept in AWB. Project folders and operator folders are already included. ${OWNER_RULE}`,
    {
      host_id: z.string().min(1).describe('Runtime Host id or name.'),
      path: z.string().min(1).max(1024).describe('Absolute path on that host.'),
      label: z.string().max(80).optional(),
      remove: z.boolean().optional(),
    },
    async ({ host_id, path, label, remove }, extra) => owner(extra, async (who, memory) => {
      const hostId = await host(who.accountId, host_id);
      if (remove) {
        const key = path.trim().replace(/[\\/]+$/, '');
        const found = (await memory.listFolders(who.accountId)).find((f) => f.host_id === hostId && f.path === key);
        if (!found) throw new MemoryError(404, 'folder_not_found', 'That folder is not registered.');
        await memory.removeFolder(who.accountId, found.id);
        return { removed: { host_id: hostId, path: found.path } };
      }
      const saved = await memory.addFolder(who.accountId, { host_id: hostId, path, label }, who.owner.id);
      return { folder: { id: saved.id, host_id: saved.host_id, path: saved.path, label: saved.label } };
    }),
  );

  server.tool(
    'propose_memory_change',
    'Propose a change to AWB memory from a ticket run: a new or updated entry, or deleting one. Nothing changes until the account owner approves it. Say in reason what you learned and why later work needs it. Never include a password, token or key.',
    {
      action: z.enum(['save', 'delete']).optional().describe('Default save.'),
      name: z.string().min(1).max(100),
      ...targetArgs,
      description: z.string().max(300).optional(),
      type: z.enum(['user', 'feedback', 'project', 'reference']).optional(),
      body: z.string().optional(),
      reason: z.string().min(1).max(2000),
    },
    async (args, extra) => {
      const caller = getCallerAgent(extra as any);
      if (!ctx.memoryService) return err('Memory tools require the integrated AWB server.');
      if (!caller?.agentId || caller.clientType !== 'runtime-child' || !caller.runtimeRunId) {
        return err('propose_memory_change requires an authenticated Runtime Host child session with a bound run id. In a native session the owner uses save_memory.');
      }
      try {
        const identity = await resolveCallerIdentityRow(ctx.dataSource, caller.agentId);
        if (!identity) return err('The runtime identity was not found.');
        const accountId = caller.accountId || normalizeAgentAccountId(identity.account_id);
        if (!accountId) return err('The runtime API key is not scoped to an account.');
        const proposal = await ctx.memoryService.propose(accountId, { ...args, ...(await target(accountId, args)) }, { agent_id: caller.agentId, run_id: caller.runtimeRunId });
        return ok({ id: proposal.id, status: proposal.status, message: 'Proposal recorded. The account owner must approve it before memory changes.' });
      } catch (error: any) {
        return fail(error);
      }
    },
  );
}
