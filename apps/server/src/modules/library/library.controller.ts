import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { LibraryError, LibraryService, type LibraryUser } from './library.service';

type LibraryRequest = Request & { currentUser: LibraryUser };

/** 파일 전송은 기존 POST /api/resources/upload 및 GET /api/resources/:id/raw 경로를 쓴다. */
@ApiBearerAuth('user-session')
@ApiTags('library')
@Controller('api/library')
@UseGuards(AuthGuard)
export class LibraryController {
  constructor(private readonly library: LibraryService) {}

  private async respond(res: Response, accountId: string, work: () => Promise<unknown>, status = 200) {
    if (!accountId) return res.status(400).json({ error: 'account_id_required', message: 'account_id is required.' });
    try {
      const result = await work();
      return res.status(status).json(result);
    } catch (error) {
      if (!(error instanceof LibraryError)) throw error;
      return res.status(error.status).json({ error: error.code, message: error.message });
    }
  }

  @Get()
  async list(@Query('account_id') accountId: string, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, accountId, () => this.library.list(accountId));
  }

  @Post()
  async create(@Body() body: any, @Req() req: LibraryRequest, @Res() res: Response) {
    const accountId = typeof body?.account_id === 'string' ? body.account_id : '';
    const resource_id = typeof body?.resource_id === 'string' ? body.resource_id : '';
    return this.respond(res, accountId, () => this.library.create(accountId, req.currentUser, body, { resource_id }), 201);
  }

  @Get('apps/latest')
  async latestApp(@Query('account_id') accountId: string, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, accountId, () => this.library.latestApp(accountId));
  }

  @Delete(':id')
  async remove(@Param('id') id: string, @Query('account_id') accountId: string, @Req() req: LibraryRequest, @Res() res: Response) {
    return this.respond(res, accountId, () => this.library.remove(accountId, req.currentUser, id));
  }
}
