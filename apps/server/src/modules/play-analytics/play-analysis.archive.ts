import { type EntityManager } from 'typeorm';
import { PlayApp } from '../../entities/PlayApp';
import { PlayRetentionCohort } from '../../entities/PlayRetentionCohort';
import { PlaySectionChurn } from '../../entities/PlaySectionChurn';
import { PlaySectionDaily } from '../../entities/PlaySectionDaily';
import { PlaySession } from '../../entities/PlaySession';
import { analyzePlay, group } from './play-analysis.logic';
import { readHistory, readSessions } from './play-analysis.data';
import { matchesFilters, PLAY_DEFAULT_FILTERS } from './play-rollup.logic';

/**
 * Preserve anonymous daily trends beyond the lifetime of individual visits. Never add up daily distinct
 * counts to answer multi-day funnel questions: the interactive report deduplicates the original installs.
 */
export async function archivePlayDay(manager: EntityManager, app: PlayApp, day: string, now: number) {
  const rows = await readSessions(manager.createQueryBuilder(PlaySession, 's')
    .where('s.app_id = :app AND s.local_day = :day', { app: app.id, day }));
  const base = { app_id: app.id, local_day: day };
  const daily: Record<string, unknown>[] = [];
  const churn: Record<string, unknown>[] = [];
  const cohorts: Record<string, unknown>[] = [];
  if (rows.length) {
    const history = await readHistory(manager, app.id, rows, { versions: [], os: [], channels: [], actors: [], internal: 'include' }, now);
    // Index return sessions once, so grouping by an acquisition build never loses returns after an upgrade.
    const groups = group(rows, s => JSON.stringify([s.channel, s.actor_kind, s.internal, s.version, s.os]));
    const sorted = [...groups].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b));
    const sets = new Map<string, typeof rows>();
    const sizes = new Map<string, number>();
    for (const [key, sessions] of sorted) {
      const { channel, actor_kind, internal } = sessions[0];
      const audience = JSON.stringify([channel, actor_kind, internal]);
      const n = sizes.get(audience) ?? 0;
      sizes.set(audience, n + 1);
      const dest = n < 60 ? key : JSON.stringify([channel, actor_kind, internal, '(other)', '(other)']);
      if (!sets.has(dest)) sets.set(dest, []);
      for (const s of sessions) sets.get(dest)!.push(s);
    }
    for (const [key, items] of sets) {
      const [channel, actor_kind, internal, version, os] = JSON.parse(key);
      const dims = { channel, actor_kind, internal, version, os };
      const audience = matchesFilters(dims, PLAY_DEFAULT_FILTERS) ? PLAY_DEFAULT_FILTERS
        : { channels: [channel], actors: [actor_kind], internal: internal ? 'only' as const : 'exclude' as const, versions: [], os: [] };
      const following = new Map();
      const active = new Set<string>();
      for (const s of items) {
        const returns = history.following.get(s.install_id) ?? [];
        if (!following.has(s.install_id)) following.set(s.install_id, returns.filter(f => matchesFilters(f, audience)));
        for (const v of history.visits.get(s.session_id) ?? []) active.add(history.canonical(v.section_id));
      }
      const catalog = history.catalog.filter(c => active.has(c.section_id));
      const report = analyzePlay(items, { ...history, catalog, following }, { from: day, to: day, now, churnDays: app.churn_days });
      if (report.new_installs) cohorts.push({ ...dims, installs: report.new_installs, points: report.retention });
      for (const s of report.sections) {
        const cell = { ...dims, section_id: s.section_id, lane: s.lane };
        daily.push({ ...cell, visits: s.visits, installs: s.installs, active_ms_sum: s.active_ms_sum, length: s.length,
          median_active_ms: s.median_active_ms, outcomes: s.outcomes, fails: s.fails, stuck: s.stuck, low_fps: s.low_fps });
        if (s.first_reaches) churn.push({ ...cell, stopped: s.stopped, churn: s.churn, pending: s.pending,
          returned_1d: s.returned_1d, returned_7d: s.returned_7d, abnormal_stops: s.abnormal_stops });
      }
    }
  }
  const stamp = { ...base, account_id: app.account_id, computed_at: new Date(now).toISOString() };
  for (const [table, cells] of [[PlaySectionDaily, daily], [PlayRetentionCohort, cohorts], [PlaySectionChurn, churn]] as const) {
    await manager.delete(table, base);
    if (cells.length > 0) await manager.save(manager.create(table, { ...stamp, cells }));
  }
}
