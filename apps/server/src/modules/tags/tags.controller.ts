import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull, type EntityTarget } from 'typeorm';
import { AuthGuard } from '../../common/guards/auth.guard';
import { parseTags } from '../../common/tags';
import { Account } from '../../entities/Account';
import { Action } from '../../entities/Action';
import { AutomationSchedule } from '../../entities/AutomationSchedule';
import { Contact } from '../../entities/Contact';
import { Memo } from '../../entities/Memo';
import { Project } from '../../entities/Project';
import { QaScenario } from '../../entities/QaScenario';
import { Resource } from '../../entities/Resource';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { SecurityProfile } from '../../entities/SecurityProfile';
import { Ticket } from '../../entities/Ticket';

/** What carries tags: the column they are in and which rows count. A memo calls them labels. `owner`: private to the account's owner. */
const TAGGED: Record<string, { entity: EntityTarget<any>; column?: string; where?: Record<string, unknown>; owner?: boolean }> = {
  project: { entity: Project },
  host: { entity: RuntimeHost, where: { is_active: 1 } },
  ticket: { entity: Ticket, where: { archived_at: IsNull() } },
  action: { entity: Action },
  schedule: { entity: AutomationSchedule },
  resource: { entity: Resource },
  qa: { entity: QaScenario },
  security: { entity: SecurityProfile },
  memo: { entity: Memo, column: 'labels', where: { state: In(['active', 'archived']) }, owner: true },
  contact: { entity: Contact, where: { state: 'active' }, owner: true },
};

export interface KnownTag {
  tag: string;
  count: number;
  /** How many items of each kind carry it. */
  kinds: Record<string, number>;
}

/**
 * The tags already in use (docs/tags.md), so that a tag field anywhere offers the same words. Read only: each item's own route
 * writes its tags.
 */
@ApiTags('tags')
@Controller('api/tags')
@UseGuards(AuthGuard)
export class TagsController {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  @Get()
  async list(@Req() req: any): Promise<{ tags: KnownTag[] }> {
    const accounts: string[] = req.accessibleAccountIds ?? [];
    // Memos and contacts are private to the account's owner, whoever else may work in the account.
    const owned = (await this.dataSource.getRepository(Account).find({ where: { owner_user_id: req.currentUser.id }, select: ['id'] })).map((a) => a.id);
    const known = new Map<string, KnownTag>();
    for (const [kind, { entity, column = 'tags', where, owner }] of Object.entries(TAGGED)) {
      const rows = await this.dataSource.getRepository(entity).find({
        select: ['id', column], where: { ...where, account_id: In(owner ? owned : accounts) },
      });
      for (const tag of rows.flatMap((row) => (Array.isArray(row[column]) ? row[column] : parseTags(row[column])) as string[])) {
        const key = tag.toLowerCase();
        const entry = known.get(key) ?? { tag, count: 0, kinds: {} };
        entry.count += 1;
        entry.kinds[kind] = (entry.kinds[kind] ?? 0) + 1;
        known.set(key, entry);
      }
    }
    return { tags: [...known.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)) };
  }
}
