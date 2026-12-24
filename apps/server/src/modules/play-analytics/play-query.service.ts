import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Between, DataSource, In, SelectQueryBuilder } from 'typeorm';
import { PlayApp } from '../../entities/PlayApp';
import { PlayDailyStat } from '../../entities/PlayDailyStat';
import { PlayIngestKey } from '../../entities/PlayIngestKey';
import { PlayRetentionCohort } from '../../entities/PlayRetentionCohort';
import { PlaySectionVisit } from '../../entities/PlaySectionVisit';
import { PlaySession } from '../../entities/PlaySession';
import { Project } from '../../entities/Project';
import { PlayInputError, playAppView } from './play-admin.service';
import {
  addDays, daysBetween, isLocalDay, matchesFilters, median, percentile, PLAY_DEFAULT_FILTERS, PLAY_LENGTH_EDGES_MS, sumCells,
  type PlayFilters,
} from './play-rollup.logic';
import type { PlayRetentionPoint } from './play-analysis.types';
import { analyzePlay, rate } from './play-analysis.logic';
import { readHistory, readSessions } from './play-analysis.data';
import { PlayRollupService } from './play-rollup.service';
import { PLAY_ACTOR_KINDS, PLAY_CHANNELS } from './play-schema';

const MAX_RANGE_DAYS = 400;
const DEFAULT_RANGE_DAYS = 30;
const SESSION_PAGE = 50;
/** Values a filter control is offered, most-played first. Versions and systems are text the sender chooses. */
const FACET_VALUES = 50;
/**
 * Rows a single read brings into memory for the middle values (median, 9-in-10) and the per-player counts.
 * A period with more sessions than this is answered from this many of them; the totals are still exact.
 */
const SAMPLE_ROWS = 200_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PlayRangeQuery {
  from?: unknown; to?: unknown; version?: unknown; channel?: unknown; actor?: unknown; os?: unknown; internal?: unknown;
}

const listParam = (value: unknown): string[] | null => {
  if (value === undefined || value === null) return null;
  const text = Array.isArray(value) ? value.join(',') : String(value);
  return [...new Set(text.split(',').map(item => item.trim()).filter(Boolean))].slice(0, 50);
};

/**
 * Reads for the screen and the MCP tools (docs/play-analytics.md "화면", "지표의 정의") — both go through here so
 * they cannot disagree. Additive numbers come from the daily rollup; distinct installs and medians, which
 * cannot be added up across days or cells, are read from the sessions themselves.
 */
@Injectable()
export class PlayQueryService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly rollup: PlayRollupService,
  ) {}

  /** The app, only when it belongs to one of the caller's accounts. Otherwise the same 404 as a missing app. */
  async requireApp(accountIds: readonly string[], appId: string): Promise<PlayApp> {
    const app = UUID_RE.test(String(appId)) ? await this.dataSource.getRepository(PlayApp).findOneBy({ id: appId }) : null;
    if (!app || !accountIds.includes(app.account_id)) throw new PlayInputError('Play app not found', 404, 'app_not_found');
    return app;
  }

  /**
   * from/to are local days, both included. Absent filters mean the default view (people, not team machines,
   * playtest and release builds); the word "all" widens one filter to every value.
   */
  parseRange(query: PlayRangeQuery, today = new Date().toISOString().slice(0, 10)): { from: string; to: string; filters: PlayFilters } {
    // A player east of UTC is already in tomorrow's local day.
    const to = isLocalDay(query.to) ? query.to : addDays(today, 1);
    const from = isLocalDay(query.from) ? query.from : addDays(to, -(DEFAULT_RANGE_DAYS - 1));
    if (from > to) throw new PlayInputError('from must not be after to');
    if (daysBetween(from, to).length > MAX_RANGE_DAYS) throw new PlayInputError(`The range may cover at most ${MAX_RANGE_DAYS} days`);
    const pick = (value: unknown, fallback: string[], known?: readonly string[]): string[] => {
      const list = listParam(value);
      if (list === null) return [...fallback];
      if (list.includes('all')) return [];
      return known ? list.filter(item => known.includes(item)) : list;
    };
    const internal = query.internal === 'include' || query.internal === 'only' ? query.internal : 'exclude';
    return {
      from, to,
      filters: {
        versions: pick(query.version, []), channels: pick(query.channel, PLAY_DEFAULT_FILTERS.channels, PLAY_CHANNELS),
        actors: pick(query.actor, PLAY_DEFAULT_FILTERS.actors, PLAY_ACTOR_KINDS), os: pick(query.os, []), internal,
      },
    };
  }

  private sessionsIn(app: PlayApp, from: string, to: string, filters: PlayFilters | null): SelectQueryBuilder<PlaySession> {
    const query = this.dataSource.getRepository(PlaySession).createQueryBuilder('s')
      .where('s.app_id = :appId AND s.local_day >= :from AND s.local_day <= :to', { appId: app.id, from, to });
    if (!filters) return query;
    if (filters.versions.length > 0) query.andWhere('s.version IN (:...versions)', { versions: filters.versions });
    if (filters.channels.length > 0) query.andWhere('s.channel IN (:...channels)', { channels: filters.channels });
    if (filters.actors.length > 0) query.andWhere('s.actor_kind IN (:...actors)', { actors: filters.actors });
    if (filters.os.length > 0) query.andWhere('s.os IN (:...os)', { os: filters.os });
    if (filters.internal !== 'include') query.andWhere('s.internal = :internal', { internal: filters.internal === 'only' });
    return query;
  }

  private async cells(app: PlayApp, from: string, to: string): Promise<PlayDailyStat[]> {
    // Whatever ingest marked since the last pass is rebuilt first, so a reader never sees a stale day.
    await this.rollup.flush(app.id);
    return this.dataSource.getRepository(PlayDailyStat).find({ where: { app_id: app.id, local_day: Between(from, to) } });
  }

  /** Values present in the range, whatever the filters — the choices the filter controls offer. */
  private facets(cells: PlayDailyStat[]) {
    const count = (pick: (cell: PlayDailyStat) => string) => {
      const totals = new Map<string, number>();
      for (const cell of cells) totals.set(pick(cell), (totals.get(pick(cell)) || 0) + cell.sessions);
      return [...totals.entries()].map(([value, sessions]) => ({ value, sessions })).sort((a, b) => b.sessions - a.sessions || (a.value < b.value ? -1 : 1)).slice(0, FACET_VALUES);
    };
    return {
      versions: count(cell => cell.version), channels: count(cell => cell.channel), actors: count(cell => cell.actor_kind), os: count(cell => cell.os),
      internal_sessions: cells.filter(cell => cell.internal).reduce((sum, cell) => sum + cell.sessions, 0),
      sessions: cells.reduce((sum, cell) => sum + cell.sessions, 0),
    };
  }

  /** Listing many games must not scan visits. Only display cohorts from the last nightly snapshot. */
  private async recentRetention(appId: string, today: string) {
    const from = addDays(today, -29);
    const rows = await this.dataSource.getRepository(PlayRetentionCohort).find({
      where: { app_id: appId, local_day: Between(from, today) }, order: { computed_at: 'DESC' },
    });
    const totals = new Map<number, { count: number; n: number }>();
    for (const row of rows) {
      for (const cell of row.cells) {
        if (!matchesFilters(cell as Pick<PlaySession, 'channel' | 'actor_kind' | 'internal' | 'version' | 'os'>, PLAY_DEFAULT_FILTERS)) continue;
        for (const point of cell.points as PlayRetentionPoint[]) {
          const total = totals.get(point.day) ?? { count: 0, n: 0 };
          total.count += point.count;
          total.n += point.n;
          totals.set(point.day, total);
        }
      }
    }
    if (!totals.get(1)?.n) return null;
    const summary = (day: number) => rate(totals.get(day)?.count ?? 0, totals.get(day)?.n ?? 0);
    return { from, to: today, computed_at: rows[0].computed_at, d1: summary(1), d7: summary(7) };
  }

  async listApps(accountIds: readonly string[], today = new Date().toISOString().slice(0, 10)) {
    if (accountIds.length === 0) return [];
    const apps = await this.dataSource.getRepository(PlayApp).find({ where: { account_id: In([...accountIds]) }, order: { name: 'ASC', app_key: 'ASC' } });
    if (apps.length === 0) return [];
    const projectIds = [...new Set(apps.map(app => app.project_id).filter((id): id is string => !!id))];
    const projects = projectIds.length > 0 ? await this.dataSource.getRepository(Project).find({ where: { id: In(projectIds) }, select: ['id', 'name'] }) : [];
    const projectName = new Map(projects.map(project => [project.id, project.name]));
    const keys = await this.dataSource.getRepository(PlayIngestKey).find({ where: { app_id: In(apps.map(app => app.id)) }, select: ['app_id', 'kind', 'revoked_at'] });
    const to = addDays(today, 1);
    const from = addDays(to, -7);
    return Promise.all(apps.map(async app => {
      const cells = await this.cells(app, from, to);
      const shown = sumCells(cells.filter(cell => matchesFilters(cell, PLAY_DEFAULT_FILTERS)));
      const everything = sumCells(cells);
      const installs = await this.sessionsIn(app, from, to, PLAY_DEFAULT_FILTERS).select('COUNT(DISTINCT s.install_id)', 'n').getRawOne<{ n: string | number }>();
      const active = keys.filter(key => key.app_id === app.id && !key.revoked_at);
      return {
        ...playAppView(app),
        retention: await this.recentRetention(app.id, today),
        project_name: app.project_id ? projectName.get(app.project_id) ?? null : null,
        keys: { client: active.filter(key => key.kind === 'client').length, server: active.filter(key => key.kind === 'server').length },
        week: {
          from, to, sessions: shown.sessions, active_installs: Number(installs?.n || 0), new_installs: shown.new_installs,
          active_ms_sum: shown.active_ms_sum, all_sessions: everything.sessions,
        },
      };
    }));
  }

  async analysis(app: PlayApp, query: PlayRangeQuery, now = Date.now()) {
    const { from, to, filters } = this.parseRange(query, new Date(now).toISOString().slice(0, 10));
    const rows = await readSessions(this.sessionsIn(app, from, to, filters));
    const history = await readHistory(this.dataSource.manager, app.id, rows, filters, now);
    return analyzePlay(rows, history, { from, to, now, churnDays: app.churn_days });
  }

  async overview(app: PlayApp, query: PlayRangeQuery) {
    const { from, to, filters } = this.parseRange(query);
    const cells = await this.cells(app, from, to);
    const shown = cells.filter(cell => matchesFilters(cell, filters));
    const totals = sumCells(shown);
    const sessions = this.sessionsIn(app, from, to, filters);
    const activeInstalls = Number((await sessions.clone().select('COUNT(DISTINCT s.install_id)', 'n').getRawOne<{ n: string | number }>())?.n || 0);
    const perDay = await sessions.clone().select('s.local_day', 'day').addSelect('COUNT(DISTINCT s.install_id)', 'n').groupBy('s.local_day')
      .getRawMany<{ day: string; n: string | number }>();
    const lengths = (await sessions.clone().select('s.active_ms', 'active_ms').limit(SAMPLE_ROWS).getRawMany<{ active_ms: string | number }>()).map(row => Number(row.active_ms));
    const installsByDay = new Map(perDay.map(row => [row.day, Number(row.n)]));
    const byDay = new Map<string, PlayDailyStat[]>();
    for (const cell of shown) byDay.set(cell.local_day, [...(byDay.get(cell.local_day) ?? []), cell]);
    return {
      app: playAppView(app), from, to, filters, facets: this.facets(cells),
      totals: {
        sessions: totals.sessions, active_installs: activeInstalls, new_installs: totals.new_installs,
        active_ms_sum: totals.active_ms_sum, dur_ms_sum: totals.dur_ms_sum,
        median_active_ms: median(lengths), p90_active_ms: percentile(lengths, 90),
        active_ms_per_install: activeInstalls > 0 ? Math.round(totals.active_ms_sum / activeInstalls) : null,
        abnormal_sessions: totals.abnormal_sessions,
        abnormal_rate: totals.sessions > 0 ? totals.abnormal_sessions / totals.sessions : null,
        end_reasons: totals.end_reasons,
      },
      days: daysBetween(from, to).map(day => {
        const sum = sumCells(byDay.get(day) ?? []);
        return { day, sessions: sum.sessions, active_installs: installsByDay.get(day) ?? 0, new_installs: sum.new_installs, active_ms_sum: sum.active_ms_sum };
      }),
    };
  }

  async sessions(app: PlayApp, query: PlayRangeQuery & { before?: unknown }) {
    const { from, to, filters } = this.parseRange(query);
    const cells = await this.cells(app, from, to);
    const totals = sumCells(cells.filter(cell => matchesFilters(cell, filters)));
    const sessions = this.sessionsIn(app, from, to, filters);
    const lengths = (await sessions.clone().select('s.active_ms', 'active_ms').limit(SAMPLE_ROWS).getRawMany<{ active_ms: string | number }>()).map(row => Number(row.active_ms));
    const perInstall = (await sessions.clone().select('s.install_id', 'install').addSelect('COUNT(*)', 'n').groupBy('s.install_id').limit(SAMPLE_ROWS)
      .getRawMany<{ install: string; n: string | number }>()).map(row => Number(row.n));
    // Newest first. The cursor is the last row shown (start time, then session id), so sessions that began in
    // the same millisecond are neither skipped nor repeated.
    const page = sessions.clone().orderBy('s.started_at', 'DESC').addOrderBy('s.session_id', 'DESC').take(SESSION_PAGE + 1);
    const [beforeAt, beforeId] = typeof query.before === 'string' ? query.before.split('|') : [];
    if (beforeAt && !Number.isNaN(Date.parse(beforeAt))) {
      page.andWhere('(s.started_at < :beforeAt OR (s.started_at = :beforeAt AND s.session_id < :beforeId))', { beforeAt, beforeId: beforeId || '' });
    }
    const rows = await page.getMany();
    return {
      app: playAppView(app), from, to, filters, facets: this.facets(cells),
      totals: {
        sessions: totals.sessions, active_ms_sum: totals.active_ms_sum, dur_ms_sum: totals.dur_ms_sum,
        median_active_ms: median(lengths), p90_active_ms: percentile(lengths, 90),
        end_reasons: totals.end_reasons, abnormal_sessions: totals.abnormal_sessions,
      },
      length: { edges_ms: [...PLAY_LENGTH_EDGES_MS], buckets: totals.length_buckets },
      per_install: {
        installs: perInstall.length, median_sessions: median(perInstall),
        one: perInstall.filter(n => n === 1).length, two: perInstall.filter(n => n === 2).length,
        three_to_five: perInstall.filter(n => n >= 3 && n <= 5).length, six_or_more: perInstall.filter(n => n >= 6).length,
      },
      list: rows.slice(0, SESSION_PAGE).map(row => this.sessionView(row)),
      next_before: rows.length > SESSION_PAGE ? `${rows[SESSION_PAGE - 1].started_at}|${rows[SESSION_PAGE - 1].session_id}` : null,
    };
  }

  async session(app: PlayApp, sessionId: string) {
    const row = UUID_RE.test(String(sessionId))
      ? await this.dataSource.getRepository(PlaySession).findOneBy({ app_id: app.id, session_id: sessionId.toLowerCase() }) : null;
    if (!row) throw new PlayInputError('Session not found', 404, 'session_not_found');
    const visits = await this.dataSource.getRepository(PlaySectionVisit).find({ where: { app_id: app.id, session_id: row.session_id }, order: { enter_ms: 'ASC', visit: 'ASC' } });
    return {
      session: {
        ...this.sessionView(row), commit_sha: row.commit_sha, build_number: row.build_number, engine: row.engine, config: row.config,
        os_ver: row.os_ver, arch: row.arch, device: row.device, gpu: row.gpu, screen: row.screen, browser: row.browser, locale: row.locale,
        tags: row.tags ?? [], consent: row.consent, sdk: row.sdk, fps_avg: row.fps_avg, fps_p05: row.fps_p05, has_start: row.has_start,
      },
      visits: visits.map(visit => ({
        visit: visit.visit, section_id: visit.section_id, lane: visit.lane, via: visit.via, source: visit.source,
        enter_ms: visit.enter_ms, exit_ms: visit.exit_ms, active_ms: visit.active_ms, dur_ms: visit.dur_ms,
        outcome: visit.outcome, closed_by: visit.closed_by, fails: visit.fails,
      })),
    };
  }

  /** One session as a list row. The install is shown shortened: enough to tell rows apart, not to look one up. */
  private sessionView(row: PlaySession) {
    return {
      session_id: row.session_id, install: row.install_id.slice(0, 8), n: row.n, started_at: row.started_at, ended_at: row.ended_at, local_day: row.local_day,
      tz_min: row.tz_min, dur_ms: row.dur_ms, active_ms: row.active_ms, idle_ms: row.idle_ms, bg_ms: row.bg_ms, pause_ms: row.pause_ms,
      end_reason: row.end_reason, end_synthetic: row.end_synthetic, version: row.version, channel: row.channel, actor_kind: row.actor_kind,
      internal: row.internal, client: row.client, os: row.os, events: row.events, fails: row.fails, end_main: row.end_main, end_place: row.end_place,
    };
  }
}
