import { EntityManager, In, LessThanOrEqual, type SelectQueryBuilder } from 'typeorm';
import { PlayInstall } from '../../entities/PlayInstall';
import { PlaySection } from '../../entities/PlaySection';
import { PlaySectionVisit } from '../../entities/PlaySectionVisit';
import { PlaySession } from '../../entities/PlaySession';
import { PlayInputError } from './play-admin.service';
import { group, type PlayHistory, type Session, type Visit } from './play-analysis.logic';
import { matchesFilters, type PlayFilters } from './play-rollup.logic';

// Never compute a "last stop" from an arbitrarily truncated session history.
const MAX_SESSIONS = 100_000;
const MAX_VISITS = 250_000;
const BATCH = 500;
function bounded(count: number, limit: number) {
  if (count > limit) throw new PlayInputError('Too many sessions or visits. Choose a shorter date range.', 413, 'analysis_range_too_large');
}
export async function readSessions(query: SelectQueryBuilder<PlaySession>): Promise<Session[]> {
  const fields: Array<keyof Session> = [
    'session_id', 'install_id', 'local_day', 'started_at', 'ended_at', 'end_reason', 'end_main', 'end_place', 'active_ms',
    'version', 'os', 'channel', 'internal', 'actor_kind', 'gpu_vendor', 'screen', 'fps_avg', 'fps_p05', 'dropped',
    'gap_ms', 'early_steps', 'hitches', 'tz_min',
  ];
  const rows = await query.select(fields.map(f => 's.' + f)).orderBy('s.started_at').addOrderBy('s.session_id').limit(MAX_SESSIONS + 1).getMany();
  bounded(rows.length, MAX_SESSIONS);
  return rows;
}

/** The range selects arrivals. Prior visits and later returns have no date/version/OS cutoff at the edges of that range. */
export async function readHistory(manager: EntityManager, appId: string, sessions: Session[], filters: PlayFilters, now: number): Promise<PlayHistory> {
  const catalog = await manager.find(PlaySection, { where: { app_id: appId } });
  const aliases = new Map(catalog.filter(c => c.alias_of).map(c => [c.section_id, c.alias_of!]));
  const canonical = (id: string) => aliases.get(id) ?? id;
  const firstSessions = new Set<string>();
  const earliest: PlayHistory['earliest'] = new Map();
  const following: PlayHistory['following'] = new Map();
  const visits: Visit[] = [];
  const ids = [...new Set(sessions.map(s => s.install_id))];
  const audience = { ...filters, versions: [], os: [] };
  let seen = 0, prior = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const where = { app_id: appId, install_id: In(batch) };
    const installs = await manager.find(PlayInstall, { where, select: ['first_session_id'] });
    for (const install of installs) firstSessions.add(install.first_session_id);
    const rows = await manager.find(PlaySession, {
      where: { ...where, started_at: LessThanOrEqual(new Date(now).toISOString()), has_start: true },
      select: ['install_id', 'session_id', 'started_at', 'local_day', 'channel', 'actor_kind', 'internal'],
      order: { started_at: 'ASC', session_id: 'ASC' }, take: MAX_VISITS - seen + 1,
    });
    bounded(seen += rows.length, MAX_VISITS);
    for (const [id, list] of group(rows.filter(s => matchesFilters(s, audience)), s => s.install_id)) following.set(id, list);
    const first = await manager.createQueryBuilder(PlaySectionVisit, 'v')
      .select('v.install_id', 'install').addSelect('v.section_id', 'section').addSelect('MIN(v.entered_at)', 'start')
      .where('v.app_id = :appId AND v.install_id IN (:...batch)', { appId, batch })
      .groupBy('v.install_id').addGroupBy('v.section_id').limit(MAX_VISITS - prior + 1)
      .getRawMany<{ install: string; section: string; start: string }>();
    bounded(prior += first.length, MAX_VISITS);
    for (const row of first) {
      const id = canonical(row.section);
      if (!earliest.has(row.install)) earliest.set(row.install, new Map());
      const times = earliest.get(row.install)!;
      if (!times.has(id) || times.get(id)! > row.start) times.set(id, row.start);
    }
  }
  for (let i = 0; i < sessions.length; i += BATCH) {
    const batch = sessions.slice(i, i + BATCH).map(s => s.session_id);
    const page = await manager.find(PlaySectionVisit, {
      where: { app_id: appId, session_id: In(batch) },
      select: ['session_id', 'section_id', 'lane', 'active_ms', 'outcome', 'enter_act', 'entered_at', 'enter_ms', 'exit_ms',
        'gap_ms', 'last_step', 'fails', 'fail_causes', 'local_day'],
      order: { entered_at: 'ASC', visit: 'ASC' }, take: MAX_VISITS - visits.length + 1,
    });
    bounded(visits.length + page.length, MAX_VISITS);
    for (const row of page) visits.push(row);
  }
  return { catalog, firstSessions, earliest, following, visits: group(visits, v => v.session_id), canonical };
}
