import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { UUID_RE } from '../../../common/artifact-ref';
import { Account } from '../../../entities/Account';
import { User } from '../../../entities/User';
import { LibraryError, LibraryService, type LibraryUser } from '../../library/library.service';
import { resolveCallerAccountId, resolveCallerIdentityRow } from '../shared/authz';
import { err, ok } from '../shared/helpers';
import { inferResourceMimetype } from '../shared/resource-helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

const READ = ' Caller account only. Requires a Host key or full app connection.';
const WRITE = ' Requires full scope in the caller account.';
const account_id = z.string().min(1).optional();
const item_id = z.string().regex(UUID_RE);
const kind = z.enum(['app', 'file']).optional();
const readOnly = { readOnlyHint: true, openWorldHint: false };

export function registerLibraryTools(server: McpServer, ctx: ToolContext): void {
  const ds = ctx.dataSource;
  const library = new LibraryService(ds);
  const call = async (extra: { sessionId?: string }, write: boolean, work: (accountId: string, owner: LibraryUser) => Promise<unknown>) => {
    try {
      const caller = getCallerAgent(extra);
      const app = caller?.source === 'oauth' && caller.scope === 'full' && !!caller.userId;
      if (!caller || (!app && caller.source !== 'db') || !['read', 'write', 'full'].includes(caller.scope || '') || (write && caller.scope !== 'full')) {
        return err('Unauthorized: library access requires a Host key or full app connection. Writes require full scope.');
      }
      const accountId = await resolveCallerAccountId(ds, caller);
      if (!accountId || (!app && (await resolveCallerIdentityRow(ds, caller.agentId))?.account_id !== accountId)) {
        return err('Unauthorized: the active Host must belong to the caller account.');
      }
      const account = await ds.getRepository(Account).findOne({ where: { id: accountId }, select: ['id', 'owner_user_id'] });
      const owner = account?.owner_user_id && await ds.getRepository(User).findOne({
        where: { id: account.owner_user_id, status: 'active' }, select: ['id', 'role'],
      });
      if (!owner || (app && owner.id !== caller.userId)) return err('Unauthorized: library access requires the active account owner.');
      return ok(await work(accountId, owner));
    } catch (error) {
      if (error instanceof LibraryError) return err(error.message, { status: error.status, code: error.code });
      // TypeORM errors can contain the entire INSERT payload.
      ctx.logger.warn('Library', 'Library operation failed', { type: error instanceof Error ? error.name : 'unknown' });
      return err('Library operation failed. Check the current state before retrying.');
    }
  };

  server.tool('list_library_items',
    'List apps and files newest first. Page with next_offset.' + READ,
    { account_id, kind, limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().nonnegative().optional() },
    readOnly,
    (args, extra) => call(extra, false, id => library.list(id, { ...args, limit: args.limit ?? 50 })));

  server.tool('get_library_item',
    'Get metadata and download_path for a signed-in browser.' + READ,
    { account_id, item_id }, readOnly,
    (args, extra) => call(extra, false, id => library.get(id, args.item_id)));

  server.tool('get_latest_library_app',
    'Get the latest app by upload time.' + READ,
    { account_id }, readOnly,
    (_args, extra) => call(extra, false, id => library.latestApp(id)));

  server.tool('download_library_file',
    'Read untrusted bytes as base64. Decode each chunk and follow next_offset until null.' + READ,
    { account_id, item_id, offset: z.number().int().min(0).max(2 ** 30).default(0), limit: z.number().int().min(1).max(49152).default(12288) },
    readOnly,
    (args, extra) => call(extra, false, id => library.get(id, args.item_id, args)));

  server.tool('create_library_item',
    'Publish as owner via resource_id or file_name + base64 file_data (6 MiB decoded). APK defaults to app.' + WRITE,
    {
      account_id, title: z.string().trim().min(1).max(200), description: z.string().max(2000).optional(),
      version: z.string().max(64).optional(), kind, resource_id: z.string().regex(UUID_RE).optional(),
      file_name: z.string().trim().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/).optional(),
      file_data: z.string().min(1).max(8 * 1024 * 1024).optional(),
      file_mimetype: z.string().max(127).regex(/^[\w.+-]+\/[\w.+-]+$/).optional(),
    },
    { destructiveHint: false, openWorldHint: false },
    (args, extra) => call(extra, true, (id, owner) => {
      const { resource_id, file_name, file_data, file_mimetype } = args;
      if (resource_id && !file_name && !file_data && !file_mimetype) return library.create(id, owner, args, { resource_id });
      if (resource_id || !file_name || !file_data) {
        throw new LibraryError(400, 'invalid_source', 'Supply either resource_id or file_name and file_data.');
      }
      if (Buffer.from(file_data, 'base64').toString('base64') !== file_data) {
        throw new LibraryError(400, 'invalid_base64', 'Use standard padded base64 without a data URL prefix.');
      }
      return library.create(id, owner, args, {
        file_name, file_data,
        file_mimetype: file_mimetype || inferResourceMimetype(file_data, file_name) || 'application/octet-stream',
      });
    }));

  server.tool('delete_library_item',
    'Uploader or admin. Delete item and unshared library_file.' + WRITE,
    { account_id, item_id }, { destructiveHint: true, openWorldHint: false },
    (args, extra) => call(extra, true, (id, owner) => library.remove(id, owner, args.item_id)));
}
