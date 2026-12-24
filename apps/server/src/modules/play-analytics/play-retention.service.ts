import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, LessThan } from 'typeorm';
import { flushSqljs } from '../../db';
import { PlayApp } from '../../entities/PlayApp';
import { PlayDeletion } from '../../entities/PlayDeletion';
import { PlayDirtyDay } from '../../entities/PlayDirtyDay';
import { PlayEvent } from '../../entities/PlayEvent';
import { PlayInstall } from '../../entities/PlayInstall';
import { PlaySectionVisit } from '../../entities/PlaySectionVisit';
import { PlaySession } from '../../entities/PlaySession';
import { LogService } from '../../services/log.service';
import { PlayRollupService } from './play-rollup.service';
import { PLAY_LIMITS } from './play-schema';

const PAGE_SIZE = 5_000;
const DAY = 86_400_000;
type DetailTable = typeof PlayEvent | typeof PlaySectionVisit | typeof PlaySession | typeof PlayInstall | typeof PlayDeletion;

/** Daily detail expiry. Anonymous rollups survive, including the original first day of a still active install. */
@Injectable()
export class PlayRetentionService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly rollup: PlayRollupService,
    private readonly log: LogService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV !== 'test') this.schedule();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    const next = new Date();
    next.setHours(3, 30, 0, 0);
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
    this.timer = setTimeout(() => {
      void this.run().catch(() => this.log.warn('PlayAnalytics', 'detail expiry failed')).finally(() => this.schedule());
    }, next.getTime() - Date.now());
    this.timer.unref?.();
  }

  async run(now = Date.now()): Promise<void> {
    for (const app of await this.dataSource.getRepository(PlayApp).find()) {
      if (this.stopped) return;
      try {
        await this.expire(app, now);
        await this.rollup.refreshAnalysis(app, now);
      } catch {
        this.log.warn('PlayAnalytics', 'daily maintenance failed for app ' + app.id);
      }
    }
  }

  async expire(app: PlayApp, now: number): Promise<void> {
    const raw = new Date(now - app.raw_retention_days * DAY).toISOString();
    const detail = new Date(now - app.detail_retention_days * DAY).toISOString();
    const day = detail.slice(0, 10);
    const replay = new Date(now - PLAY_LIMITS.pastWindowMs).toISOString();
    const appId = app.id;
    const prune = async (entity: DetailTable, condition: string) => {
      // Both databases support a bounded subquery. Commit each page before taking the next 5,000 ids.
      let count = 0;
      do {
        count = await this.dataSource.transaction(async manager => {
          const page = manager.createQueryBuilder(entity, 'r').select('r.id')
            .where('r.app_id = :appId').andWhere(condition).limit(PAGE_SIZE);
          const deleted = await manager.createQueryBuilder().delete().from(entity)
            .where('id IN (' + page.getQuery() + ')', { appId, raw, detail, day, replay }).execute();
          return deleted.affected ?? 0;
        });
      } while (!this.stopped && count === PAGE_SIZE);
    };

    try {
      await prune(PlayDeletion, 'r.deleted_at < :replay');
      // Don't purge a day that has yet to be rolled up. A busy backlog can span more than one flush.
      await this.rollup.flush(appId);
      if (await this.dataSource.getRepository(PlayDirtyDay).existsBy({ app_id: appId, local_day: LessThan(day) })) return;
      await prune(PlayEvent, 'r.received_at < :raw');
      // Visits can cross midnight. Expire by their session's local day, then remove the sessions themselves.
      await prune(PlaySectionVisit, 'r.session_id IN (SELECT s.session_id FROM play_sessions s WHERE s.app_id = :appId AND s.local_day < :day)');
      await prune(PlaySession, 'r.local_day < :day');
      await prune(PlayInstall, 'r.last_seen_at < :detail AND NOT EXISTS (SELECT 1 FROM play_sessions s WHERE s.app_id = :appId AND s.install_id = r.install_id)');
    } finally {
      await flushSqljs(this.dataSource);
    }
  }
}
