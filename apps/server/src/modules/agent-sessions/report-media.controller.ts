import { Body, Controller, Delete, Get, OnModuleDestroy, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { HOST_RPC_FAILED_STATUS } from '../../common/host-rpc-status';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { hasPermission, PERMISSIONS } from '../../common/types/permissions';
import { AccountAccessService } from '../../services/account-access.service';
import { AuthService } from '../../services/auth.service';
import { AgentSessionError, AgentSessionsService } from './agent-sessions.service';
import { parseByteRange } from './agent-sessions.controller';
import { reportFrame, reportFrameHeaders } from './report-frame';

const ROUTE = 'hosts/:managerId/:cli/sessions/:sessionId/report-media';
const IDLE_MS = 15 * 60_000;
const CHUNK = 2 * 1024 * 1024;
const key = () => randomBytes(24).toString('hex');
const video = /\.(?:mp4|m4v|mov|webm|mkv|ogv)$/i;
const image = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;

interface View {
  login: string;
  user: string;
  account: string;
  manager: string;
  cli: string;
  session: string;
  report: string;
  files: Map<string, string>;
  dynamic?: Set<string>;
  expires: number;
}

function validAsset(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 2048 && (image.test(name) || video.test(name))
    && !/[:\\?#%\x00-\x1f\x7f]/.test(name)
    && name.split('/').every(part => !!part && !part.startsWith('.') && !/[. ]$/.test(part));
}

// The opaque frame has no AWB credentials. Static reports get individual file
// keys. An empty manifest requests a base for names computed at runtime.
@Controller('api/agent-sessions')
export class ReportMediaController implements OnModuleDestroy {
  private readonly views = new Map<string, View>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly sweep = setInterval(() => {
    for (const [id, v] of this.views) if (v.expires <= Date.now()) this.views.delete(id);
  }, 60_000).unref();

  constructor(private readonly sessions: AgentSessionsService, private readonly auth: AuthService,
    private readonly accounts: AccountAccessService) {}

  onModuleDestroy() {
    clearInterval(this.sweep);
    this.views.clear();
  }

  @Get('report-frame')
  frame(@Res() res: Response) {
    return res.set(reportFrameHeaders).type('html').send(reportFrame);
  }

  @Post(ROUTE)
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.USE_AGENT_SESSIONS)
  async open(@Req() req: Request, @Body() body: { report?: unknown; assets?: unknown }, @Res() res: Response) {
    res.set('Cache-Control', 'private, no-store');
    const { report, assets } = body ?? {};
    if (typeof report !== 'string' || report.length > 4096 || !/\.html?$/i.test(report)
      || !Array.isArray(assets) || assets.length > 256 || !assets.every(validAsset)) {
      return res.status(400).json({ error: 'invalid_report_media' });
    }
    const managerId = String(req.params.managerId);
    const cli = String(req.params.cli);
    const sessionId = String(req.params.sessionId);
    const account = (req as any).currentAccountId;
    const user = (req as any).currentUser.id;
    const login = req.headers.authorization!.slice(7).trim();
    try {
      await this.sessions.requireSessionHost(account, managerId, cli, sessionId);
    } catch (err) {
      if (err instanceof AgentSessionError) return res.status(err.status).json({ error: err.code });
      throw err;
    }
    if (this.views.size >= 512 || [...this.views.values()].filter(v => v.user === user).length >= 64) {
      return res.status(429).json({ error: 'report_media_limit' });
    }
    const id = key();
    const files = new Map(assets.map(name => [key(), name]));
    this.views.set(id, { account, user, login, manager: managerId, cli, session: sessionId, report, files,
      dynamic: assets.length ? undefined : new Set(), expires: Date.now() + IDLE_MS });
    return res.status(201).json({ id, files: [...files.keys()] });
  }

  @Delete(ROUTE + '/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.USE_AGENT_SESSIONS)
  close(@Req() req: Request, @Param('id') id: string, @Res() res: Response) {
    const view = this.views.get(id);
    if (view && view.login === req.headers.authorization!.slice(7).trim() && view.account === (req as any).currentAccountId
        && view.manager === req.params.managerId && view.cli === req.params.cli && view.session === req.params.sessionId) {
      this.views.delete(id);
    }
    return res.status(204).end();
  }

  @Get(['report-media/:id/:file', 'report-media/:id/assets/*asset'])
  async media(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    res.set({
      'Cache-Control': 'private, no-store, no-transform', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "sandbox; default-src 'none'",
      // The frame has an opaque origin, including on the same AWB site.
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    const v = this.views.get(id);
    // Express has already decoded each wildcard segment. Reject encoded path
    // separators as well as traversal, devices/schemes and non-media extensions.
    const parts = req.params.asset;
    const name = v?.dynamic && Array.isArray(parts) && parts.every(part => !part.includes('/'))
      ? parts.join('/') : v?.files.get(String(req.params.file));
    const dest = req.headers['sec-fetch-dest'];
    if (!v || !validAsset(name) || (req.headers.authorization && req.headers.authorization !== 'Bearer ' + v.login)
      || (dest && dest !== (video.test(name) ? 'video' : 'image'))) return res.status(404).end();
    if (v.dynamic) {
      if (v.dynamic.size >= 256 && !v.dynamic.has(name)) return res.status(429).end();
      v.dynamic.add(name);
    }
    const range = parseByteRange(req.headers.range);
    if (!range) return res.status(416).end();
    const current = () => this.views.get(id) === v && v.expires > Date.now() && this.auth.validateSession(v.login)?.userId === v.user;
    // Bound simultaneous host reads, including HTTP/2 bursts from image galleries.
    if (this.waiting.length >= 384) return res.status(429).end();
    if (this.active < 8) this.active++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try {
      if (res.destroyed) return;
      let start = range.start;
      let end = start;
      let version = '';
      do {
        if (!current()) throw new AgentSessionError(403, 'report_closed');
        const owner = (await this.accounts.usersWithAccess(v.account)).find(u => u.id === v.user);
        if (!owner || !hasPermission(owner.role, JSON.parse(owner.permissions || '[]'), PERMISSIONS.USE_AGENT_SESSIONS)) {
          this.views.delete(id);
          throw new AgentSessionError(403, 'report_closed');
        }
        const length = version ? Math.min(end - start + 1, CHUNK) : Math.min(range.length ?? CHUNK, CHUNK);
        const part = await this.sessions.readReportMedia(v.account, v.user, v.manager, v.cli, v.session, v.report, name, start, length);
        if (res.destroyed) return;
        if (!current()) throw new AgentSessionError(403, 'report_closed');
        if (typeof part?.base64 !== 'string' || part.base64.length > 4 * Math.ceil(8 * 1024 * 1024 / 3)) {
          throw new AgentSessionError(HOST_RPC_FAILED_STATUS, 'invalid_report_media');
        }
        const bytes = Buffer.from(part.base64, 'base64');
        const mime = part.mime_type;
        const isVideo = video.test(name);
        const allowed = isVideo ? /^video\/(mp4|webm|ogg)$/ : /^image\/(png|jpeg|gif|webp|bmp|avif)$/;
        const tag = '"' + part.size + '-' + part.mtime_ms + '"';
        if (typeof mime !== 'string' || !allowed.test(mime) || !Number.isSafeInteger(part.size) || !Number.isSafeInteger(part.mtime_ms)
          || part.size > (isVideo ? 200 : 8) * 1024 * 1024 || !bytes.length || part.offset !== start
          || bytes.length !== (isVideo ? Math.min(length, part.size - start) : part.size)
          || (version && version !== tag)) throw new AgentSessionError(HOST_RPC_FAILED_STATUS, 'invalid_report_media');
        v.expires = Date.now() + IDLE_MS;
        if (!version) {
          version = tag;
          end = Math.min(part.size, start + (range.length ?? part.size)) - 1;
          res.set({ 'Content-Type': mime, 'Content-Length': String(end - start + 1), ETag: tag });
          if (isVideo) res.set('Accept-Ranges', 'bytes');
          if (req.headers.range) res.status(206).set('Content-Range', 'bytes ' + start + '-' + end + '/' + part.size);
          if (req.method === 'HEAD') return res.end();
        }
        if (start + bytes.length > end) return res.end(bytes.subarray(0, end - start + 1));
        start += bytes.length;
        if (!res.write(bytes)) {
          await new Promise<void>(resolve => {
            const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
            res.once('drain', done).once('close', done);
          });
        }
      } while (!res.destroyed);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      return res.status(err instanceof AgentSessionError ? err.status : HOST_RPC_FAILED_STATUS).end();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}
