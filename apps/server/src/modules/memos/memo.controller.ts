import { Body, Controller, Delete, Get, Header, HttpException, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { z } from 'zod';
import { AuthGuard } from '../../common/guards/auth.guard';
import { headerToken, loginToken } from '../../common/login-token';
import type { Memo } from '../../entities/Memo';
import type { MemoFile } from '../../entities/MemoFile';
import { AuthService } from '../../services/auth.service';
import { MemoFilesService, memoFileView } from './memo-files.service';
import { MemoLockService } from './memo-lock.service';
import { appendRow, fileRow } from './memo-text';
import { MemoService, memoInput, type MemoWriter } from './memo.service';
import { memoTicket, spendMemoTicket } from './memo-tickets';

const password = z.string().max(200);

/**
 * Memos of the signed-in user (docs/memos.md). A locked memo answers 423 until this login has typed the memo password; every
 * answer is no-store, so that nothing of it stays in the browser.
 */
@ApiTags('memos')
@Controller('api/memos')
@UseGuards(AuthGuard)
export class MemoController {
  constructor(
    private readonly memos: MemoService,
    private readonly files: MemoFilesService,
    private readonly lock: MemoLockService,
  ) {}

  @Get() @Header('Cache-Control', 'no-store')
  async list(@Query() query: Record<string, unknown>, @Req() req: any) {
    const { account_id: _account, ...input } = query;
    const accounts = await this.memos.accountsOf(req.currentUser.id);
    const [page, labels, lock] = await Promise.all([
      this.memos.list(accounts, input), this.memos.labels(accounts), this.lock.state(req.currentUser.id, headerToken(req)),
    ]);
    return { ...page, labels, lock };
  }

  @Post() @Header('Cache-Control', 'no-store')
  async create(@Body() body: any, @Req() req: any) {
    const { account_id: _account, ...input } = body ?? {};
    const accounts = await this.memos.accountsOf(req.currentUser.id);
    if (!accounts.includes(req.currentAccountId)) throw new HttpException('account_access_denied', 403);
    return this.memos.view(await this.memos.create(req.currentAccountId, input, this.writer(req)));
  }

  @Get('lock') @Header('Cache-Control', 'no-store')
  lockState(@Req() req: any) { return this.lock.state(req.currentUser.id, headerToken(req)); }

  /** Opens the locked memos for this login. `ok: false` with a `retry_at` means: too many wrong tries. */
  @Post('lock/open') @Header('Cache-Control', 'no-store')
  async open(@Body() body: unknown, @Req() req: any) {
    const ok = await this.lock.unlock(req.currentUser.id, headerToken(req), memoInput(z.object({ password }), body).password);
    return { ok, lock: await this.lock.state(req.currentUser.id, headerToken(req)) };
  }

  /** The person is still here: a locked memo on the screen stays open. */
  @Post('lock/keep') @Header('Cache-Control', 'no-store')
  async keep(@Req() req: any) { this.lock.keep(headerToken(req)); return this.lock.state(req.currentUser.id, headerToken(req)); }

  @Post('lock/close') @Header('Cache-Control', 'no-store')
  async close(@Req() req: any) { this.lock.close(headerToken(req)); return this.lock.state(req.currentUser.id, headerToken(req)); }

  @Post('lock/password') @Header('Cache-Control', 'no-store')
  async setPassword(@Body() body: unknown, @Req() req: any) {
    const input = memoInput(z.object({ password, current: password.optional() }), body);
    const ok = await this.lock.setPassword(req.currentUser.id, headerToken(req), input.password, input.current);
    return { ok, lock: await this.lock.state(req.currentUser.id, headerToken(req)) };
  }

  @Delete('trash') @Header('Cache-Control', 'no-store')
  async emptyTrash(@Req() req: any) {
    const memos = await this.memos.trashed(await this.memos.accountsOf(req.currentUser.id));
    if (memos.some(memo => memo.locked)) this.lock.require(headerToken(req));
    await this.memos.destroy(memos);
    memos.forEach(memo => this.memos.emit(memo, 'deleted', this.writer(req)));
    return { deleted: memos.length };
  }

  @Post('files/:file/thumb')
  async setThumb(@Param('file') id: string, @Body() body: unknown, @Req() req: any) {
    const { file } = await this.ownFile(req, id);
    await this.files.setThumb(file, Buffer.from(memoInput(z.object({ jpeg: z.string().max(400_000) }), body).jpeg, 'base64'));
    return { ok: true };
  }

  /** One part of a file; the body is the bytes themselves (common/http-body-parsers.ts). */
  @Put('files/:file/chunks/:seq')
  async putChunk(@Param('file') id: string, @Param('seq') seq: string, @Req() req: any) {
    if (!Buffer.isBuffer(req.body)) throw new HttpException('memo_file_part', 400);
    const { file } = await this.ownFile(req, id);
    return this.files.putChunk(file, Number(seq), req.body);
  }

  @Get(':id') @Header('Cache-Control', 'no-store')
  async get(@Param('id') id: string, @Req() req: any) { return this.memos.view(await this.own(req, id)); }

  @Patch(':id') @Header('Cache-Control', 'no-store')
  async update(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    const { account_id: _account, ...input } = body ?? {};
    return this.memos.view(await this.memos.update(await this.own(req, id), input, this.writer(req)));
  }

  @Post(':id/check') @Header('Cache-Control', 'no-store')
  async check(@Param('id') id: string, @Body() body: unknown, @Req() req: any) {
    return this.memos.view(await this.memos.check(await this.own(req, id), body, this.writer(req)));
  }

  @Delete(':id')
  async remove(@Param('id') id: string, @Req() req: any) {
    await this.memos.remove(await this.own(req, id), this.writer(req));
    return { ok: true };
  }

  /** Announces a file; its parts follow. */
  @Post(':id/files') @Header('Cache-Control', 'no-store')
  async beginFile(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return memoFileView(await this.files.begin(await this.own(req, id), body));
  }

  private writer(req: any): MemoWriter { return { userId: req.currentUser.id, agent: '' }; }

  private async own(req: any, id: string): Promise<Memo> {
    const memo = await this.memos.find(await this.memos.accountsOf(req.currentUser.id), id);
    if (memo.locked) this.lock.require(headerToken(req));
    return memo;
  }

  private async ownFile(req: any, id: string) {
    const found = await this.files.find(await this.memos.accountsOf(req.currentUser.id), id);
    if (found.memo.locked) this.lock.require(headerToken(req));
    return found;
  }
}

/** Bytes of memo files for media tags and download links, which sign in with the login cookie, and for agents with a ticket. */
@ApiTags('memos')
@Controller('api/memos/files')
export class MemoMediaController {
  constructor(
    private readonly auth: AuthService,
    private readonly memos: MemoService,
    private readonly files: MemoFilesService,
    private readonly lock: MemoLockService,
  ) {}

  /** An agent's file (MCP tool `add_memo_file`). The ticket names the memo, the file and who puts it there. */
  @Put('upload')
  async upload(@Req() req: Request) {
    const token = String(req.headers['x-memo-ticket'] ?? '');
    const ticket = memoTicket(token, 'add');
    if (!ticket) throw new HttpException('memo_ticket_invalid', 401);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpException('memo_file_input', 400);
    spendMemoTicket(token);
    const memo = await this.memos.find([ticket.accountId], ticket.memoId);
    const file = await this.files.add(memo, { name: ticket.name, mime: ticket.mime }, req.body);
    await this.memos.update(memo, {}, { userId: ticket.userId, agent: ticket.agent }, body => appendRow(body, fileRow(file.name, file.id)));
    return memoFileView(file);
  }

  @Get(':file/thumb')
  async thumb(@Param('file') id: string, @Req() req: Request, @Res() res: Response) {
    const { file, locked } = await this.readable(id, req);
    if (this.unchanged(res, req, `thumb-${file.id}`, locked)) return;
    const jpeg = await this.files.thumb(file);
    if (!jpeg) throw new HttpException('memo_file_not_found', 404);
    res.type('image/jpeg').send(jpeg);
  }

  @Get(':file/raw')
  async raw(@Param('file') id: string, @Query('download') download: string | undefined, @Req() req: Request, @Res() res: Response) {
    const { file, locked } = await this.readable(id, req);
    if (!file.ready) throw new HttpException('memo_file_not_found', 404);
    if (this.unchanged(res, req, file.id, locked)) return;
    // Our own address must never show somebody's file as a page: only pictures, sound and video open, everything else is saved.
    const opens = /^(image\/(?!svg)|audio\/|video\/)/i.test(file.mime);
    res.setHeader('Content-Type', file.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Disposition', `${opens && download === undefined ? 'inline' : 'attachment'}; `
      + `filename="${file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '')}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    const range = byteRange(req.headers.range, file.size);
    if (range === null) {
      res.setHeader('Content-Range', `bytes */${file.size}`);
      return void res.status(416).end();
    }
    const [start, end] = range ?? [0, file.size - 1];
    if (range) res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
    res.setHeader('Content-Length', end - start + 1);
    // A player that has buffered enough hangs up; that is not an error.
    await pipeline(Readable.from(this.files.read(file, start, end)), res).catch(error => { if (!res.destroyed) res.destroy(error); });
  }

  private async readable(id: string, req: Request): Promise<{ file: MemoFile; locked: boolean }> {
    const ticket = memoTicket(req.headers['x-memo-ticket'], 'read');
    if (ticket?.fileId === id) return { file: (await this.files.find([ticket.accountId], id)).file, locked: true };
    const token = loginToken(req);
    const user = token ? await this.auth.getSessionUser(token) : null;
    if (!user) throw new HttpException('Authentication required', 401);
    const { file, memo } = await this.files.find(await this.memos.accountsOf(user.id), id);
    if (memo.locked) this.lock.require(token);
    return { file, locked: memo.locked };
  }

  /** The browser may keep a copy but asks before it uses it, so a memo locked meanwhile stays closed. Of locked ones it keeps none. */
  private unchanged(res: Response, req: Request, tag: string, locked: boolean): boolean {
    res.setHeader('Cache-Control', locked ? 'private, no-store' : 'private, no-cache');
    res.vary('Authorization, Cookie');
    if (locked) return false;
    res.setHeader('ETag', `"${tag}"`);
    if (req.headers['if-none-match'] !== `"${tag}"`) return false;
    res.status(304).end();
    return true;
  }
}

/** undefined: the whole file; null: a range the file does not have. */
function byteRange(header: string | undefined, size: number): [number, number] | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end ? null : [start, end];
}
