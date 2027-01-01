import { Body, Controller, Delete, Get, Header, HttpCode, HttpException, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiExcludeController, ApiTags } from '@nestjs/swagger';
import { raw, type Request, type Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AuthGuard } from '../../common/guards/auth.guard';
import { headerToken, loginToken } from '../../common/login-token';
import { requestOrigin } from '../../common/public-url';
import { AuthService } from '../../services/auth.service';
import { ContactBookService } from './contact-book.service';
import { ContactCardService } from './contact-card.service';
import { ContactDaysService } from './contact-days.service';
import { ContactHistoryService } from './contact-history.service';
import { ContactImportService, MAX_IMPORT_BYTES } from './contact-import.service';
import { ContactPhoneService } from './contact-phone.service';
import { ContactPhotosService } from './contact-photos.service';
import { ContactSearchService } from './contact-search.service';
import { ContactSourcesService } from './contact-sources.service';
import { ContactsService } from './contacts.service';
import { ContactGoogleWriterService } from './google/contact-google-writer.service';
import { ContactGoogleService } from './google/contact-google.service';
import { returnPage } from './google/return-page';

const FLOW_COOKIE = 'awb_contacts_google';
const FLOW_PATH = '/api/contacts/google';

/** The file in the body. It is read only when it is known who sends it: nobody else can have the server keep 100 MB for them. */
const fileIn = (req: Request): Promise<Buffer> => new Promise((resolve, reject) =>
  raw({ type: () => true, limit: MAX_IMPORT_BYTES })(req, req.res!, (error?: unknown) => error ? reject(error) : resolve(req.body)));

/**
 * Contacts of the signed-in user (docs/contacts.md). Only the owner of the account gets an answer, an administrator does not
 * either, and no answer may stay in a browser or proxy. Words to search for come in a body: addresses end up in logs.
 */
@ApiTags('contacts')
@Controller('api/contacts')
@UseGuards(AuthGuard)
export class ContactsController {
  constructor(
    private readonly books: ContactBookService, private readonly contacts: ContactsService, private readonly finder: ContactSearchService, private readonly sources: ContactSourcesService,
    private readonly imports: ContactImportService, private readonly phones: ContactPhoneService, private readonly google: ContactGoogleService, private readonly history: ContactHistoryService,
    private readonly days: ContactDaysService, private readonly cards: ContactCardService, private readonly writer: ContactGoogleWriterService,
  ) {}

  private account(req: any): Promise<string> { return this.books.assertOwner(req.currentAccountId, req.currentUser?.id); }

  // ── Finding ──

  @Post('search') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async search(@Body() body: unknown, @Req() req: any) { return this.finder.search(await this.account(req), body ?? {}); }

  /** For the live voice assistant, which runs in the owner's browser. */
  @Post('assistant') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async assistant(@Body() body: unknown, @Req() req: any) { return this.contacts.brief(await this.account(req), body); }

  @Get('filters') @Header('Cache-Control', 'no-store')
  async filters(@Req() req: any) { return this.finder.filters(await this.account(req)); }

  // ── Whom to think of ──

  @Get('due') @Header('Cache-Control', 'no-store')
  async due(@Req() req: any) { return this.days.list(await this.account(req)); }

  @Post('due/skip') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async skip(@Body() body: unknown, @Req() req: any) { const account = await this.account(req); await this.days.skip(account, body); return this.days.list(account); }

  // ── Same person or not ──

  @Get('suggestions') @Header('Cache-Control', 'no-store')
  async suggestions(@Query('offset') offset: string, @Req() req: any) { return this.contacts.suggestions(await this.account(req), Math.max(0, Math.trunc(Number(offset)) || 0)); }

  @Post('merge') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async merge(@Body() body: unknown, @Req() req: any) { return this.contacts.merge(await this.account(req), body); }

  @Post('separate') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async separate(@Body() body: unknown, @Req() req: any) { await this.contacts.separate(await this.account(req), body); return { ok: true }; }

  // ── Sources ──

  @Get('sources') @Header('Cache-Control', 'no-store')
  async listSources(@Req() req: any) { return this.sources.list(await this.account(req)); }

  @Patch('settings') @Header('Cache-Control', 'no-store')
  async settings(@Body() body: unknown, @Req() req: any) { return this.sources.update(await this.account(req), body); }

  @Post('google/start') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async startGoogle(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const { url, cookie, secure } = await this.google.start(await this.account(req), req.currentUser.id, requestOrigin(req), String(body?.locale ?? '').slice(0, 10), String(body?.write ?? ''));
    res.cookie(FLOW_COOKIE, cookie, { httpOnly: true, sameSite: 'lax', secure, path: FLOW_PATH, maxAge: 600_000 });
    return { url };
  }

  @Post('connections') @Header('Cache-Control', 'no-store')
  async connectPhone(@Body() body: unknown, @Req() req: any) { return this.phones.connect(await this.account(req), body); }

  @Post('connections/:id/sync') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async sync(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { return this.sources.sync(await this.account(req), id, body); }

  @Delete('connections/:id') @Header('Cache-Control', 'no-store')
  async disconnect(@Param('id') id: string, @Query('purge') purge: string, @Req() req: any) { return this.sources.disconnect(await this.account(req), id, purge === '1'); }

  // ── What AWB writes at Google ──

  @Get('connections/:id/writes') @Header('Cache-Control', 'no-store')
  async listWrites(@Param('id') id: string, @Query('limit') limit: string, @Query('offset') offset: string, @Req() req: any) {
    const number = (text: string, most: number, otherwise: number) => Math.min(most, Math.max(0, Math.trunc(Number(text)) || otherwise));
    return this.writer.history(await this.account(req), id, number(limit, 5_000, 50), number(offset, 1_000_000, 0));
  }

  @Get('connections/:id/writes/review') @Header('Cache-Control', 'no-store')
  async reviewWrites(@Param('id') id: string, @Req() req: any) { return this.writer.review(await this.account(req), id); }

  @Put('connections/:id/writes') @Header('Cache-Control', 'no-store')
  async setWrites(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { const account = await this.account(req); await this.writer.set(account, id, body); return this.sources.list(account); }

  @Post('connections/:id/writes/undo') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async undoWrites(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { const account = await this.account(req); await this.writer.undo(account, id, body); return this.sources.list(account); }

  @Post('connections/:id/writes/back') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async backToWrites(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { const account = await this.account(req); await this.writer.back(account, id, body); return this.sources.list(account); }

  // ── Files ── The body is the file itself; its name stays in the browser.

  @Post('import/preview') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async preview(@Query('source') source: string, @Query('map') map: string, @Req() req: any) { return this.imports.preview(await this.account(req), await fileIn(req), { source, map }); }

  @Post('import') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async import(@Query('source') source: string, @Query('map') map: string, @Req() req: any) { return this.imports.run(await this.account(req), await fileIn(req), { source, map }); }

  @Post('imports/:id/undo') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async undo(@Param('id') id: string, @Req() req: any) { return this.imports.undo(await this.account(req), id); }

  @Get('export.vcf')
  async exportVcf(@Req() req: any, @Res() res: Response) {
    const account = await this.account(req);
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/vcard; charset=utf-8');
    await pipeline(Readable.from(this.imports.vcf(account)), res).catch(error => { if (!res.destroyed) res.destroy(error); });
  }

  @Get('export.xlsx') @Header('Cache-Control', 'no-store')
  async exportXlsx(@Query('locale') locale: string, @Req() req: any, @Res() res: Response) {
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(await this.imports.xlsx(await this.account(req), locale));
  }

  // ── Business cards ── The pictures come in a JSON body, for the two sides of a card belong together.

  @Get('card') @Header('Cache-Control', 'no-store')
  async cardStatus(@Req() req: any) { return this.cards.status(await this.account(req)); }

  @Post('card/read') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async readCard(@Body() body: unknown, @Req() req: any) { return this.cards.read(await this.account(req), body); }

  @Post('card') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async addCard(@Body() body: unknown, @Req() req: any) { return this.cards.save(await this.account(req), body); }

  // ── Trash ──

  @Delete('trash') @Header('Cache-Control', 'no-store')
  async emptyTrash(@Req() req: any) { return { deleted: await this.contacts.removeTrashed(await this.account(req), {}) }; }

  @Delete('trash/:id') @Header('Cache-Control', 'no-store')
  async purge(@Param('id') id: string, @Req() req: any) { return { deleted: await this.contacts.removeTrashed(await this.account(req), { id }) }; }

  @Post('trash/:id/restore') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async restore(@Param('id') id: string, @Req() req: any) { return this.contacts.restore(await this.account(req), id); }

  // ── One person ──

  @Post() @Header('Cache-Control', 'no-store')
  async create(@Body() body: unknown, @Req() req: any) { return this.contacts.create(await this.account(req), body); }

  @Get(':id') @Header('Cache-Control', 'no-store')
  async get(@Param('id') id: string, @Req() req: any) { return this.contacts.find(await this.account(req), id); }

  @Patch(':id') @Header('Cache-Control', 'no-store')
  async update(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { return this.contacts.update(await this.account(req), id, body); }

  @Delete(':id') @Header('Cache-Control', 'no-store')
  async trash(@Param('id') id: string, @Req() req: any) { await this.contacts.trash(await this.account(req), id); return { ok: true }; }

  @Get(':id/history') @Header('Cache-Control', 'no-store')
  async listHistory(@Param('id') id: string, @Query('limit') limit: string, @Req() req: any) {
    return this.history.list(await this.account(req), id, { limit: Math.min(Math.max(Math.trunc(Number(limit)) || 20, 1), 500) });
  }

  /** The owner was in touch: written down, and a day that was waiting for it is done. Answers with the person and the new `entry`. */
  @Post(':id/history') @Header('Cache-Control', 'no-store')
  async addHistory(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { const account = await this.account(req); const entry = await this.history.add(account, id, body); return { ...await this.contacts.find(account, id), entry }; }

  @Patch(':id/history/:entry') @Header('Cache-Control', 'no-store')
  async changeHistory(@Param('id') id: string, @Param('entry') entry: string, @Body() body: unknown, @Req() req: any) {
    const account = await this.account(req);
    await this.history.change(account, id, entry, body);
    return this.contacts.find(account, id);
  }

  @Delete(':id/history/:entry') @Header('Cache-Control', 'no-store')
  async removeHistory(@Param('id') id: string, @Param('entry') entry: string, @Query('undo') undo: string, @Req() req: any) { await this.history.remove(await this.account(req), id, entry, undo === '1'); return { ok: true }; }

  @Put(':id/next') @Header('Cache-Control', 'no-store')
  async setNext(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { const account = await this.account(req); await this.days.setNext(account, id, body ?? {}); return this.contacts.find(account, id); }

  @Delete(':id/next') @Header('Cache-Control', 'no-store')
  async forgetNext(@Param('id') id: string, @Req() req: any) { const account = await this.account(req); await this.days.setNext(account, id, null); return this.contacts.find(account, id); }

  /** The picture the owner chose; the body is the picture itself. */
  @Put(':id/photo') @Header('Cache-Control', 'no-store')
  async setPhoto(@Param('id') id: string, @Req() req: any) {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpException('contact_photo', 400);
    return this.contacts.setPhoto(await this.account(req), id, req.body);
  }

  @Delete(':id/photo') @Header('Cache-Control', 'no-store')
  async removePhoto(@Param('id') id: string, @Req() req: any) { return this.contacts.setPhoto(await this.account(req), id, null); }

  @Delete(':id/cards/:record') @Header('Cache-Control', 'no-store')
  async removeCard(@Param('id') id: string, @Param('record') record: string, @Req() req: any) { return this.contacts.removeCard(await this.account(req), id, record); }

  @Post(':id/split') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async split(@Param('id') id: string, @Body() body: unknown, @Req() req: any) { return this.contacts.split(await this.account(req), id, body); }

  @Post(':id/keep') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async keep(@Param('id') id: string, @Req() req: any) { return this.contacts.keep(await this.account(req), id); }
}

/** What arrives without a login header: pictures (the login cookie), a phone (its token) and the way back from Google (its state). */
@ApiExcludeController()
@Controller('api/contacts')
export class ContactsPublicController {
  constructor(
    private readonly auth: AuthService, private readonly books: ContactBookService, private readonly photos: ContactPhotosService, private readonly phones: ContactPhoneService, private readonly google: ContactGoogleService,
  ) {}

  @Get('photos/:id')
  async photo(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const token = loginToken(req);
    const user = token ? await this.auth.getSessionUser(token) : null;
    if (!user) throw new HttpException('Authentication required', 401);
    const photo = /^[0-9a-f-]{36}$/i.test(id) ? await this.photos.read(await this.books.accountsOf(user.id), id) : null;
    if (!photo) throw new HttpException('contact_photo_not_found', 404);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type(photo.mime).send(photo.bytes);
  }

  @Post('ingest') @HttpCode(200) @Header('Cache-Control', 'no-store')
  ingest(@Body() body: unknown, @Req() req: Request) { return this.phones.receive(headerToken(req), body); }

  @Get('google/callback')
  async googleCallback(@Query() query: Record<string, unknown>, @Req() req: Request, @Res() res: Response) {
    const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find(part => part.startsWith(`${FLOW_COOKIE}=`))?.slice(FLOW_COOKIE.length + 1) ?? '';
    const result = await this.google.returned(query, cookie);
    this.closed(res);
    res.clearCookie(FLOW_COOKIE, { path: FLOW_PATH });
    // Only the browser that began goes back to the screen it came from.
    if (result.step === 'done') return res.redirect(303, `/contacts?connect=${result.write ? 'review' : 'done'}`);
    if (result.step === 'failed' && result.known) return res.redirect(303, `/contacts?connect=${result.reason}`);
    return res.status(result.step === 'failed' ? 400 : 200).type('html').send(returnPage(result, String(req.headers['accept-language'] ?? '')));
  }

  @Post('google/confirm')
  async googleConfirm(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const result = await this.google.confirmed(body?.state, body?.pass);
    this.closed(res);
    return res.status(result.step === 'done' ? 200 : 400).type('html').send(returnPage(result, String(req.headers['accept-language'] ?? '')));
  }

  /** The address of these pages holds a code. */
  private closed(res: Response): void {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
}
