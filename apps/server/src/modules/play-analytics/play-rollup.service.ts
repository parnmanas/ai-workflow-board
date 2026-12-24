import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, LessThan, MoreThan } from 'typeorm';
import { flushSqljs } from '../../db';
import { PlayApp } from '../../entities/PlayApp';
import { archivePlayDay } from './play-analysis.archive';
import { PlayDailyStat } from '../../entities/PlayDailyStat';
import { PlayDirtyDay } from '../../entities/PlayDirtyDay';
import { PlayInstall } from '../../entities/PlayInstall';
import { PlaySession } from '../../entities/PlaySession';
import { LogService } from '../../services/log.service';
import { PlayIngestService } from './play-ingest.service';
import { PLAY_SESSION_CLOSE_AFTER_MS } from './play-projection';
import { addDays, createDayRollup } from './play-rollup.logic';

const TICK_MS = 5 * 60_000;
const DAYS_PER_PASS = 400;
/** One pass closes sessions in rounds of this many until none are left or its time is up. */
const SESSIONS_PER_CLOSE = 200;
const CLOSE_PASS_MS = 20_000;
const SESSIONS_PER_PAGE = 5_000;

/**
 * Daily rollups (docs/play-analytics.md "집계"). Ingest marks the local days it touched; this service rebuilds
 * each marked day from that day's sessions — whole, never incrementally — every five minutes and whenever a
 * reader asks for an app's numbers. It also closes sessions that never sent an end record.
 */
@Injectable()
export class PlayRollupService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ingest: PlayIngestService,
    private readonly log: LogService,
  ) {}

  onModuleInit(): void {
    // Tests drive the passes themselves; a background pass would race their assertions.
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        await this.closeStaleSessions(now);
        await this.flush();
      } catch (error: any) {
        this.log.warn('PlayAnalytics', `rollup pass failed: ${String(error?.message || error).slice(0, 300)}`);
      }
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /** Sessions with no end record and nothing heard for 24 hours take their last known lengths and end as `unknown`. */
  async closeStaleSessions(now = Date.now()): Promise<number> {
    const before = new Date(now - PLAY_SESSION_CLOSE_AFTER_MS).toISOString();
    const deadline = Date.now() + CLOSE_PASS_MS;
    const failed = new Set<string>();
    let closed = 0;
    for (;;) {
      const stale = await this.dataSource.getRepository(PlaySession).find({
        where: { end_reason: '', last_seen_at: LessThan(before) }, select: ['id'], order: { last_seen_at: 'ASC' }, take: SESSIONS_PER_CLOSE + failed.size,
      });
      const todo = stale.filter(session => !failed.has(session.id));
      if (todo.length === 0) break;
      for (const session of todo) {
        // One session that cannot be rebuilt must not keep every other one open.
        try { await this.ingest.rebuildSession(session.id, now); closed += 1; } catch (error: any) {
          failed.add(session.id);
          this.log.warn('PlayAnalytics', `could not close a stale session: ${String(error?.message || error).slice(0, 200)}`);
        }
      }
      if (Date.now() > deadline || failed.size > SESSIONS_PER_CLOSE) break;
    }
    return closed;
  }

  /** Rebuilds every marked day, of one app or of all. Returns how many days it rebuilt. */
  async flush(appId?: string): Promise<number> {
    const marks = await this.dataSource.getRepository(PlayDirtyDay).find({
      where: appId ? { app_id: appId } : {}, order: { marked_at: 'ASC' }, take: DAYS_PER_PASS,
    });
    for (const mark of marks) await this.rebuildDay(mark);
    return marks.length;
  }

  /** Re-evaluate pending outcomes and late offline returns. 45 days of late arrivals plus D30 and timezone slack. */
  async refreshAnalysis(app: PlayApp, now = Date.now()): Promise<void> {
    const since = addDays(new Date(now).toISOString().slice(0, 10), -80);
    const days = await this.dataSource.getRepository(PlayDailyStat).createQueryBuilder('d')
      .select('d.local_day', 'day').distinct(true).where('d.app_id = :id AND d.local_day >= :since', { id: app.id, since })
      .orderBy('d.local_day').getRawMany<{ day: string }>();
    for (const { day } of days) {
      await this.dataSource.transaction(async manager => {
        if (this.dataSource.options.type === 'postgres') {
          await manager.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`play_day:${app.id}:${day}`]);
        }
        await archivePlayDay(manager, app, day, now);
      });
    }
    if (days.length) await flushSqljs(this.dataSource);
  }

  private async rebuildDay(mark: PlayDirtyDay): Promise<void> {
    // The mark is taken first and on its own, not inside the rebuild: ingest marks days with a plain insert,
    // and an uncommitted delete of the same row would make every batch of that day wait for the rebuild.
    // A batch that lands while this runs marks the day again and it is rebuilt once more.
    await this.dataSource.getRepository(PlayDirtyDay).delete({ id: mark.id });
    try {
      await this.dataSource.transaction(async manager => {
        if (this.dataSource.options.type === 'postgres') {
          await manager.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`play_day:${mark.app_id}:${mark.local_day}`]);
        }
        // A page at a time, in id order: a busy day is added up without ever being in memory whole.
        const day = createDayRollup();
        for (let after = ''; ;) {
          const page = await manager.find(PlaySession, {
            where: { app_id: mark.app_id, local_day: mark.local_day, ...(after ? { id: MoreThan(after) } : {}) },
            select: ['id', 'session_id', 'install_id', 'started_at', 'version', 'channel', 'actor_kind', 'os', 'internal', 'active_ms', 'dur_ms', 'end_reason'],
            order: { id: 'ASC' }, take: SESSIONS_PER_PAGE,
          });
          day.add(page);
          if (page.length < SESSIONS_PER_PAGE) break;
          after = page[page.length - 1].id;
        }
        const installIds = day.installs();
        const newInstalls = new Set<string>();
        for (let offset = 0; offset < installIds.length; offset += 200) {
          const installs = await manager.find(PlayInstall, {
            where: { app_id: mark.app_id, install_id: In(installIds.slice(offset, offset + 200)), first_local_day: mark.local_day }, select: ['install_id'],
          });
          for (const install of installs) newInstalls.add(install.install_id);
        }
        const cells = day.finish(installId => newInstalls.has(installId));
        await manager.delete(PlayDailyStat, { app_id: mark.app_id, local_day: mark.local_day });
        const computedAt = new Date().toISOString();
        for (let offset = 0; offset < cells.length; offset += 100) {
          await manager.save(cells.slice(offset, offset + 100).map(cell => manager.create(PlayDailyStat, {
            ...cell, account_id: mark.account_id, app_id: mark.app_id, local_day: mark.local_day, computed_at: computedAt,
          })));
        }
      });
    } catch (error) {
      // Not rebuilt: put the mark back so the next pass tries again.
      await this.dataSource.createQueryBuilder().insert().into(PlayDirtyDay)
        .values({ account_id: mark.account_id, app_id: mark.app_id, local_day: mark.local_day, marked_at: mark.marked_at }).orIgnore().updateEntity(false).execute()
        .catch(() => undefined);
      throw error;
    }
  }
}
