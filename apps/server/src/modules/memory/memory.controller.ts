import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Request, Response } from 'express';
import { Repository } from 'typeorm';
import { Account } from '../../entities/Account';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PERMISSIONS } from '../../common/types/permissions';
import {
  MEMORY_BODY_MAX_BYTES, MEMORY_DESCRIPTION_MAX, MEMORY_HOOK_MAX, MEMORY_INDEX_BYTE_LIMIT, MEMORY_INDEX_LINE_LIMIT, MEMORY_INDEX_WARN_BYTES, MEMORY_INDEX_WARN_LINES, MEMORY_TYPES,
} from './memory-format';
import { MemorySyncService } from './memory-sync.service';
import { MemoryService, summarize } from './memory.service';

/**
 * AWB 메모리(docs/memory.md) — 공용 · 프로젝트 · 호스트 · 호스트의 한 폴더 범위의 주제 항목, 그것을 받는 폴더,
 * 호스트별 동기화 상태, 사람이 정할 것. `/api/accounts/:id/…` 경로라 계정 접근은 AccountAccessService 가 묶는다
 * (그 계정의 소유자만). 쓰기는 여기서 소유자를 한 번 더 확인한다 — 공용 메모리는 모든 에이전트의 프롬프트에 들어간다.
 */
@ApiTags('memory')
@ApiBearerAuth('user-session')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.MANAGE_AGENTS)
@Controller('api/accounts/:accountId/memory')
export class MemoryController {
  constructor(
    private readonly memory: MemoryService,
    private readonly sync: MemorySyncService,
    @InjectRepository(Account) private readonly accounts: Repository<Account>,
  ) {}

  private userId(req: Request): string {
    return (req as any).currentUser?.id || '';
  }

  private async owner(req: Request, accountId: string): Promise<void> {
    const userId = this.userId(req);
    if (!userId || !(await this.accounts.existsBy({ id: accountId, owner_user_id: userId }))) {
      throw Object.assign(new Error('Only the account owner can change memory.'), { status: 403, code: 'account_owner_required' });
    }
  }

  private async respond(res: Response, operation: () => Promise<unknown>, status = 200) {
    try {
      return res.status(status).json(await operation());
    } catch (error: any) {
      return res.status(error?.status || 400).json({
        error: error?.code || 'memory_request_invalid',
        message: error?.message || 'Memory request failed',
        ...(error?.detail ? { detail: error.detail } : {}),
      });
    }
  }

  /** 화면 한 번에 필요한 것 — 항목(본문은 크기만), 폴더, 호스트 상태, 열려 있는 것의 수. */
  @Get()
  overview(@Param('accountId') accountId: string, @Res() res: Response) {
    return this.respond(res, async () => {
      const [setting, entries, folders, hosts, review, others] = await Promise.all([
        this.memory.syncSetting(accountId),
        this.memory.list(accountId),
        this.memory.listFolders(accountId),
        this.sync.status(accountId),
        this.memory.reviewCount(accountId),
        this.sync.otherFolders(accountId),
      ]);
      return {
        copying: setting,
        /** 프로젝트가 아니어도 고를 수 있는 폴더. */
        other_folders: others,
        entries: entries.map(summarize),
        folders,
        hosts,
        review,
        limits: {
          description: MEMORY_DESCRIPTION_MAX, hook: MEMORY_HOOK_MAX, body_bytes: MEMORY_BODY_MAX_BYTES, types: MEMORY_TYPES,
          index_lines: MEMORY_INDEX_LINE_LIMIT, index_warn_lines: MEMORY_INDEX_WARN_LINES,
          index_bytes: MEMORY_INDEX_BYTE_LIMIT, index_warn_bytes: MEMORY_INDEX_WARN_BYTES,
        },
      };
    });
  }

  @Get('entries/:id')
  get(@Param('accountId') accountId: string, @Param('id') id: string, @Res() res: Response) {
    return this.respond(res, () => this.memory.get(accountId, id));
  }

  @Post('entries')
  create(@Param('accountId') accountId: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      const { id: _id, ...input } = body || {};
      return (await this.memory.save(accountId, input, { by: this.userId(req), source: 'user' })).entry;
    }, 201);
  }

  @Patch('entries/:id')
  update(@Param('accountId') accountId: string, @Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      return (await this.memory.save(accountId, { ...(body || {}), id }, { by: this.userId(req), source: 'user' })).entry;
    });
  }

  @Delete('entries/:id')
  remove(@Param('accountId') accountId: string, @Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      const { entry } = await this.memory.remove(accountId, id, { by: this.userId(req), source: 'user' });
      return { ok: true, id: entry.id };
    });
  }

  /** 기록 — `?entry_id=` 로 한 항목, 없으면 계정의 최근 변경. 본문은 `versions/:id` 로 따로 읽는다. */
  @Get('versions')
  history(@Param('accountId') accountId: string, @Query('entry_id') entryId: string | undefined, @Query('limit') limit: string | undefined, @Res() res: Response) {
    return this.respond(res, async () => ({ versions: await this.memory.history(accountId, { entry_id: entryId || undefined, limit: Number(limit) || 100 }) }));
  }

  @Get('versions/:id')
  version(@Param('accountId') accountId: string, @Param('id') id: string, @Res() res: Response) {
    return this.respond(res, () => this.memory.version(accountId, id));
  }

  /** 그 기록으로 되돌린다(지운 항목이면 되살린다). */
  @Post('versions/:id/restore')
  restore(@Param('accountId') accountId: string, @Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      return this.memory.restore(accountId, id, { by: this.userId(req), source: 'restore' });
    });
  }

  /** 자동 복사 — `{ mode?: 'off' | 'projects' | 'all', project_ids?, other_folders?, paused_hosts?, paused_folders? }`. 뺀 값은 그대로 둔다. */
  @Put('copying')
  copying(@Param('accountId') accountId: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      return this.memory.setSyncSetting(accountId, body || {});
    });
  }

  @Post('folders')
  addFolder(@Param('accountId') accountId: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      return this.memory.addFolder(accountId, body || {}, this.userId(req));
    }, 201);
  }

  @Delete('folders/:id')
  removeFolder(@Param('accountId') accountId: string, @Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      await this.memory.removeFolder(accountId, id);
      return { ok: true };
    });
  }

  /** 사람이 정할 것 + 에이전트가 낸 제안. */
  @Get('review')
  review(@Param('accountId') accountId: string, @Res() res: Response) {
    return this.respond(res, async () => {
      const [issues, proposals] = await Promise.all([
        this.memory.listIssues(accountId, ['open', 'resolving', 'ignored']),
        this.memory.listProposals(accountId, 'pending'),
      ]);
      return { issues, proposals };
    });
  }

  /** `{ resolution: 'awb' | 'host' | 'ignore' }` */
  @Put('issues/:id')
  resolveIssue(@Param('accountId') accountId: string, @Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      return this.memory.resolveIssue(accountId, id, body?.resolution, this.userId(req));
    });
  }

  /** `{ approve: boolean, note? }` */
  @Put('proposals/:id')
  reviewProposal(@Param('accountId') accountId: string, @Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      return this.memory.reviewProposal(accountId, id, body?.approve === true, this.userId(req), body?.note);
    });
  }

  /** 지금 맞춘다. `{ host_id? }` — 없으면 연결된 호스트 전부. */
  @Post('sync')
  syncNow(@Param('accountId') accountId: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.respond(res, async () => {
      await this.owner(req, accountId);
      const results = await this.sync.syncNow(accountId, typeof body?.host_id === 'string' && body.host_id ? body.host_id : undefined);
      return { results, hosts: await this.sync.status(accountId) };
    });
  }
}
