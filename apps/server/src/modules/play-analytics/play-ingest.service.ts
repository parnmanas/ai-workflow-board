import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In } from 'typeorm';
import { PlayApp } from '../../entities/PlayApp';
import { PlayDirtyDay } from '../../entities/PlayDirtyDay';
import { PlayEvent as PlayEventRow } from '../../entities/PlayEvent';
import { PlayIngestKey } from '../../entities/PlayIngestKey';
import { PlayInstall } from '../../entities/PlayInstall';
import { PlaySection } from '../../entities/PlaySection';
import { PlaySectionVisit } from '../../entities/PlaySectionVisit';
import { PlaySession } from '../../entities/PlaySession';
import { applyInstallAction, playInstallDeleted, type PlayInstallAction } from './play-install-actions';
import { hashPlayKey, resolvePlayKey } from './play-keys';
import { mergeHeartbeat, projectSession, type HeartbeatState, type ProjectionEvent, type VisitProjection } from './play-projection';
import { PlayRateLimiter } from './play-rate-limit';
import { checkPlayBatch, PLAY_APP_KEY_RE, PLAY_KEY_RE, PLAY_LIMITS, PLAY_UUID_RE, type PlayEvent, type PlayRejection } from './play-schema';

export const PLAY_INGEST_RATES = { perIp: 120, perKey: 1200, perInstall: 30 } as const;
/**
 * How much of the server this public route may hold at once. The database pool is shared with everything
 * else the server does, so ingest never has more than `transactions` connections out, bounds how long a
 * statement or a lock wait may take, and turns work away (503, try again shortly) instead of queueing it
 * without limit.
 */
export const PLAY_INGEST_LOAD = { transactions: 3, inFlight: 64, statementMs: 8_000, lockMs: 4_000, busyRetryS: 5 } as const;
/** What a well-behaved SDK is told on every answer. */
const SDK_CONFIG = { enabled: true, min_interval_s: 30, perf_sample_s: 300 } as const;
const TOUCH_APP_MS = 60_000;
const TOUCH_KEY_MS = 300_000;
/** Heartbeats that arrived before any event of their session: how many are held, and for how long. */
const EARLY_BEATS = 2_000;
const EARLY_BEAT_MS = 15 * 60_000;

/** Catalog aliases per app (old section id → current id). Module-level so whoever registers a catalog can drop it. */
const aliasCache = new Map<string, { at: number; map: Map<string, string> }>();
export function forgetPlayAliases(appId: string): void { aliasCache.delete(appId); }

export interface PlayIngestContext {
  receivedAt: number;
  /** Two-letter country the transport attached, or ''. Never an address. */
  country: string;
}

export interface PlayIngestReply {
  status: number;
  body: Record<string, unknown>;
  retryAfter?: number;
}

const iso = (at: number): string => new Date(at).toISOString();
const refuse = (status: number, code: string, more: Record<string, unknown> = {}, retryAfter?: number): PlayIngestReply =>
  ({ status, body: { ok: false, code, ...more }, ...(retryAfter ? { retryAfter } : {}) });

/**
 * The ingest path (docs/play-analytics.md "수집 경로"). Depends on the play_* tables only, so it can later
 * run as its own process. Order of work: shape check → key → limits → one transaction per batch that stores
 * new events and rebuilds every session they touch from the full set of its events.
 */
@Injectable()
export class PlayIngestService {
  // One limiter per kind of key, so a flood of one kind cannot push out the windows of another.
  private readonly addressLimiter = new PlayRateLimiter();
  private readonly keyLimiter = new PlayRateLimiter();
  private readonly installLimiter = new PlayRateLimiter();
  /** Events stored today per ingest key. Kept in memory: it starts again from zero when the server restarts. */
  private readonly dayCounts = new Map<string, { day: string; count: number }>();
  private readonly touched = new Map<string, number>();
  /**
   * Heartbeats of sessions no event has been stored for yet. A heartbeat alone never makes a row — rows would
   * then cost nothing against the daily cap — so it waits here, in memory only, for an event of its session.
   */
  private readonly earlyBeats = new Map<string, { at: number; heartbeat: HeartbeatState }>();
  private inFlight = 0;
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly lanes = new Map<string, Promise<void>>();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Per-address limit, checked before the body is read. `addressKey` is already a salted hash. */
  allowAddress(addressKey: string, now: number): number {
    return this.addressLimiter.hit(addressKey, PLAY_INGEST_RATES.perIp, now);
  }

  /** SDKs can still delete their records while collection is paused or the day's event budget is exhausted. */
  async deleteFromSdk(body: unknown, now: number): Promise<PlayIngestReply> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'bad_body');
    const { v, app: appKey, key: value, install, secret } = body as Record<string, unknown>;
    if (typeof value !== 'string' || !PLAY_KEY_RE.test(value)) return refuse(401, 'bad_key');
    if ((v !== undefined && v !== 1) || typeof appKey !== 'string' || !PLAY_APP_KEY_RE.test(appKey)
      || typeof install !== 'string' || !PLAY_UUID_RE.test(install)
      || typeof secret !== 'string' || !/^[a-zA-Z0-9_-]{32,256}$/.test(secret)) return refuse(400, 'bad_body');
    const { key, app } = await resolvePlayKey(this.dataSource, value, now);
    if (!key || !app || key.revoked_at || key.kind !== 'client' || app.app_key !== appKey) return refuse(401, 'bad_key');
    const blocked = this.checkLimits(app.id, key.id, install, now);
    if (blocked) return blocked;
    if (this.inFlight >= PLAY_INGEST_LOAD.inFlight) return refuse(503, 'busy', {}, PLAY_INGEST_LOAD.busyRetryS);
    this.inFlight += 1;
    try {
      const erased = await this.changeInstall(app, install, { kind: 'delete-sdk', secret });
      if (erased === 'awaiting_start') return refuse(503, 'busy', {}, 30);
      return erased ? { status: 200, body: { ok: true } } : refuse(404, 'not_found');
    } finally {
      this.inFlight -= 1;
    }
  }

  private checkLimits(appId: string, keyId: string, install: string, now: number): PlayIngestReply | null {
    const keyWait = this.keyLimiter.hit(keyId, PLAY_INGEST_RATES.perKey, now);
    if (keyWait) return refuse(429, 'rate_limited', { scope: 'key' }, keyWait);
    const installWait = this.installLimiter.hit(hashPlayKey(`${appId}:${install}`), PLAY_INGEST_RATES.perInstall, now);
    return installWait ? refuse(429, 'rate_limited', { scope: 'install' }, installWait) : null;
  }

  /** Ownership or the client key has been checked. SDK actions must also prove the install secret inside the lock. */
  async changeInstall(app: PlayApp, install: string, action: PlayInstallAction): Promise<boolean | 'awaiting_start'> {
    const base = { account_id: app.account_id, app_id: app.id };
    const at = iso(Date.now());
    const days = await this.withInstall(app.id, install, async manager => {
      const changed = await applyInstallAction(manager, app, install, action, at);
      if (Array.isArray(changed)) await this.markDirty(manager, base, changed, at);
      return changed;
    });
    if (!days) return false;
    if (days === 'awaiting_start') return days;
    if (action.kind !== 'internal') {
      for (const id of this.earlyBeats.keys()) if (id.startsWith(`${app.id}:${install}:`)) this.earlyBeats.delete(id);
    }
    await this.markDirty(this.dataSource.manager, base, days, at);
    const { flushSqljs } = await import('../../db');
    await flushSqljs(this.dataSource);
    return true;
  }

  async ingest(body: unknown, context: PlayIngestContext): Promise<PlayIngestReply> {
    const now = context.receivedAt;
    const checked = checkPlayBatch(body, now);
    if (!checked.ok) return refuse(checked.status, checked.code, checked.field ? { field: checked.field } : {});
    const { envelope } = checked;

    const { key, app } = await resolvePlayKey(this.dataSource, envelope.key, now);
    if (!key || !app || key.revoked_at) return refuse(401, 'bad_key');
    if (app.app_key !== envelope.app) return refuse(403, 'app_mismatch');
    if (key.kind !== envelope.source) return refuse(403, 'source_not_allowed');
    if (!app.enabled) return refuse(410, 'disabled', { config: { ...SDK_CONFIG, enabled: false } });
    // Every session a batch names is read back and rebuilt, so a batch may name only a few. 413 like the
    // other size limits: the sender halves the batch and sends again.
    if (new Set(checked.events.map(event => event.sid)).size > PLAY_LIMITS.sessionsPerBatch) return refuse(413, 'too_many_sessions');

    const blocked = this.checkLimits(app.id, key.id, envelope.install, now);
    if (blocked) return blocked;
    // Counted per key, so a key that leaks from a development build cannot use up the day of the others.
    const today = iso(now).slice(0, 10);
    if (this.countToday(key.id, today) >= app.daily_event_cap) {
      return refuse(429, 'daily_cap', {}, Math.min(3600, Math.ceil((Date.parse(`${today}T00:00:00.000Z`) + 86_400_000 - now) / 1000)));
    }

    const rejected: PlayRejection[] = [...checked.rejected];
    // A key takes only the channels it was issued for. The channel is stated once, in session_start, so a
    // start for another channel takes the rest of its session in this batch with it.
    const barred = new Set<string>();
    for (const event of checked.events) {
      if (event.type === 'session_start' && !key.channels.includes(event.data.build.channel)) barred.add(event.sid);
    }
    const candidates: PlayEvent[] = [];
    for (const event of checked.events) {
      if (barred.has(event.sid)) rejected.push({ i: event.i, code: 'channel_not_allowed' });
      else candidates.push(event);
    }

    let stored = 0;
    let heartbeats = 0;
    let duplicate = 0;
    let days: string[] = [];
    if (candidates.length > 0) {
      if (this.inFlight >= PLAY_INGEST_LOAD.inFlight) return refuse(503, 'busy', {}, PLAY_INGEST_LOAD.busyRetryS);
      this.inFlight += 1;
      try {
        // Batches of one install go one after the other before any of them takes a database connection;
        // then at most a few transactions run at a time, whatever arrives.
        const outcome = await this.withInstall(app.id, envelope.install, async manager => {
          if (await playInstallDeleted(manager, app.id, envelope.install, now)) return null;
          return this.store(manager, app, key, envelope, candidates, context, rejected);
        });
        if (!outcome) {
          // A Node game server shares its queue between players. 410 would shut it down for everyone.
          return key.kind === 'server' ? refuse(400, 'deleted') : refuse(410, 'deleted', { config: { ...SDK_CONFIG, enabled: false } });
        }
        ({ stored, heartbeats, duplicate, days } = outcome);
        // Marked inside the transaction too. This second mark covers a rollup that took the mark and read the
        // day's sessions while this batch was still uncommitted.
        await this.markDirty(this.dataSource.manager, { account_id: app.account_id, app_id: app.id }, days, iso(now));
        const counter = this.dayCounts.get(key.id);
        if (counter && counter.day === today) counter.count += stored;
        void this.touch(app, key, now).catch(() => undefined);
      } finally {
        this.inFlight -= 1;
      }
    }

    rejected.sort((a, b) => a.i - b.i);
    return {
      status: 200,
      body: {
        ok: true, accepted: stored + heartbeats, duplicate, rejected,
        ...(checked.warnings.length > 0 ? { warnings: checked.warnings } : {}),
        server_time: iso(now), config: SDK_CONFIG,
      },
    };
  }

  /** All writers, including server-side closure, queue on the same install. No stale projection may undo deletion. */
  private withInstall<T>(appId: string, installId: string, work: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.inOrder(`${appId}:${installId}`, () => this.limited(() => this.dataSource.transaction(async manager => {
      if (this.dataSource.options.type === 'postgres') {
        await manager.query(`SET LOCAL statement_timeout = ${PLAY_INGEST_LOAD.statementMs}`);
        await manager.query(`SET LOCAL lock_timeout = ${PLAY_INGEST_LOAD.lockMs}`);
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`play_install:${appId}:${installId}`]);
      }
      return work(manager);
    })));
  }

  /** Runs `work` after the previous work of the same lane has finished, whatever its outcome. */
  private async inOrder<T>(lane: string, work: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(lane);
    let done!: () => void;
    const mine = new Promise<void>(resolve => { done = resolve; });
    this.lanes.set(lane, mine);
    if (previous) await previous;
    try { return await work(); } finally {
      done();
      if (this.lanes.get(lane) === mine) this.lanes.delete(lane);
    }
  }

  /** At most `PLAY_INGEST_LOAD.transactions` at a time; the rest wait their turn, first come first served. */
  private async limited<T>(work: () => Promise<T>): Promise<T> {
    if (this.running >= PLAY_INGEST_LOAD.transactions) await new Promise<void>(resolve => { this.waiting.push(resolve); });
    else this.running += 1;
    try { return await work(); } finally {
      // A waiter takes this slot over; the count only drops when nobody is waiting.
      const next = this.waiting.shift();
      if (next) next(); else this.running -= 1;
    }
  }

  private async store(
    manager: EntityManager, app: PlayApp, key: PlayIngestKey,
    envelope: { install: string; source: 'client' | 'server'; sdk: string },
    candidates: PlayEvent[], context: PlayIngestContext, rejected: PlayRejection[],
  ): Promise<{ stored: number; heartbeats: number; duplicate: number; days: string[] }> {
    const receivedAt = iso(context.receivedAt);
    const base = { account_id: app.account_id, app_id: app.id };

    // Already stored, or repeated inside this batch → duplicate. Heartbeats are never stored and merge by
    // "latest wins", so repeating one changes nothing.
    const ids = [...new Set(candidates.filter(event => event.type !== 'heartbeat').map(event => event.id))];
    const known = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += 100) {
      const found = await manager.find(PlayEventRow, { where: { app_id: app.id, event_id: In(ids.slice(offset, offset + 100)) }, select: ['event_id'] });
      for (const row of found) known.add(row.event_id);
    }
    let duplicate = 0;
    const fresh: PlayEvent[] = [];
    for (const event of candidates) {
      if (event.type !== 'heartbeat') {
        if (known.has(event.id)) { duplicate += 1; continue; }
        known.add(event.id);
      }
      fresh.push(event);
    }

    const bySession = new Map<string, PlayEvent[]>();
    for (const event of fresh) bySession.set(event.sid, [...(bySession.get(event.sid) ?? []), event]);
    const install = await manager.findOneBy(PlayInstall, { app_id: app.id, install_id: envelope.install });
    const alias = await this.aliasOf(manager, app.id, context.receivedAt);
    const dirtyDays = new Set<string>();
    let stored = 0;
    let heartbeats = 0;
    let touchedInstall = false;

    for (const [sessionId, incoming] of bySession) {
      const session = await manager.findOne(PlaySession, { where: { app_id: app.id, session_id: sessionId } });
      // A session belongs to the install that opened it, and keeps the channel its start declared.
      if (session && session.install_id !== envelope.install) {
        for (const event of incoming) rejected.push({ i: event.i, code: 'bad_field', field: 'sid' });
        continue;
      }
      if (session?.channel && !key.channels.includes(session.channel)) {
        for (const event of incoming) rejected.push({ i: event.i, code: 'channel_not_allowed' });
        continue;
      }
      const existing = await manager.find(PlayEventRow, {
        where: { app_id: app.id, session_id: sessionId },
        select: ['event_id', 'source', 'seq', 'type', 'event_time', 'ms', 'act', 'data'],
      });
      // A late event for a session whose raw history has expired cannot rebuild the retained projection.
      if (session && existing.length < session.events) {
        for (const event of incoming) rejected.push({ i: event.i, code: 'time_out_of_range' });
        continue;
      }
      const events: ProjectionEvent[] = existing.map(row => ({ ...row, data: row.data as Record<string, any> | null }));
      let heartbeat: HeartbeatState | null = session && session.hb_seq >= 0 ? {
        seq: session.hb_seq, ms: session.hb_ms, act: session.hb_act, idle_ms: session.hb_idle_ms, bg_ms: session.hb_bg_ms,
        pause_ms: session.hb_pause_ms, state: session.hb_state, main: session.hb_main, place: session.hb_place, event_time: session.hb_event_time,
      } : null;
      const early = `${app.id}:${envelope.install}:${sessionId}`;
      if (!session) {
        const held = this.earlyBeats.get(early);
        if (held && context.receivedAt - held.at <= EARLY_BEAT_MS) heartbeat = held.heartbeat;
      }

      const rows: Partial<PlayEventRow>[] = [];
      const beats: PlayEvent[] = [];
      let newerHeartbeat = false;
      let ends = events.filter(event => event.type === 'session_end').length;
      for (const event of incoming) {
        if (event.type === 'heartbeat') {
          const merged = mergeHeartbeat(heartbeat, {
            seq: event.seq, ms: event.ms, act: event.act,
            idle_ms: event.data.idle_ms ?? null, bg_ms: event.data.bg_ms ?? null, pause_ms: event.data.pause_ms ?? null,
            state: event.data.state, main: event.data.main ?? null, place: event.data.place ?? null, event_time: iso(event.eventTime),
          });
          if (merged !== heartbeat) { heartbeat = merged; newerHeartbeat = true; }
          beats.push(event);
          continue;
        }
        // Past the cap an end record is still taken, so a runaway session closes — the game's own end and one
        // rebuilt from its journal, no more, or the exception would be a way around the cap.
        if (events.length >= PLAY_LIMITS.storedEventsPerSession && (event.type !== 'session_end' || ends >= PLAY_LIMITS.endsPastSessionCap)) {
          rejected.push({ i: event.i, code: 'session_event_cap' });
          continue;
        }
        if (event.type === 'session_end') ends += 1;
        const row = {
          ...base, event_id: event.id, session_id: sessionId, install_id: envelope.install, source: envelope.source, seq: event.seq,
          type: event.type, event_time: iso(event.eventTime), received_at: receivedAt, ms: event.ms, act: event.act,
          section_id: typeof event.data.sec === 'string' ? event.data.sec : null,
          name: event.data.step ?? event.data.cause ?? event.data.name ?? null,
          data: event.data,
        };
        rows.push(row);
        // A copy: after a multi-row insert the driver may write column defaults back into the objects it was given.
        events.push({ ...row });
      }
      heartbeats += beats.length;
      // A heartbeat says how far a session has got; it does not start one. Only a stored event makes a session
      // row. Until one arrives the latest heartbeat is held in memory (oldest held first out).
      if (!session && rows.length === 0) {
        if (heartbeat) {
          this.earlyBeats.delete(early);
          if (this.earlyBeats.size >= EARLY_BEATS) this.earlyBeats.delete(this.earlyBeats.keys().next().value as string);
          this.earlyBeats.set(early, { at: context.receivedAt, heartbeat });
        }
        continue;
      }
      this.earlyBeats.delete(early);
      if (rows.length > 0) {
        await manager.createQueryBuilder().insert().into(PlayEventRow).values(rows as any[]).orIgnore().updateEntity(false).execute();
        stored += rows.length;
      }
      // Nothing new (a resent batch, or a heartbeat older than the one already kept): the session is left
      // exactly as it is, "last heard" included, so a resend cannot reopen a session the server closed.
      if (rows.length === 0 && !newerHeartbeat) continue;

      const projected = projectSession({ events, heartbeat, lastSeenAt: receivedAt, now: context.receivedAt, alias });
      if (!projected) continue;
      const row = session ?? manager.create(PlaySession, { ...base, session_id: sessionId, install_id: envelope.install });
      if (session?.local_day && session.local_day !== projected.session.local_day) dirtyDays.add(session.local_day);
      Object.assign(row, projected.session, {
        internal: install?.internal_override ?? projected.session.internal,
        last_seen_at: receivedAt,
        ...(envelope.source === 'client' ? { sdk: envelope.sdk } : {}),
        hb_seq: heartbeat?.seq ?? -1, hb_ms: heartbeat?.ms ?? 0, hb_act: heartbeat?.act ?? 0,
        hb_idle_ms: heartbeat?.idle_ms ?? null, hb_bg_ms: heartbeat?.bg_ms ?? null, hb_pause_ms: heartbeat?.pause_ms ?? null,
        hb_state: heartbeat?.state ?? '', hb_main: heartbeat?.main ?? null, hb_place: heartbeat?.place ?? null, hb_event_time: heartbeat?.event_time ?? null,
      });
      await manager.save(row);
      dirtyDays.add(row.local_day);
      await this.saveVisits(manager, base, sessionId, envelope.install, projected.visits);
      touchedInstall = true;
    }

    if (touchedInstall) {
      for (const day of await this.saveInstall(manager, app, envelope.install, context, install)) dirtyDays.add(day);
    }
    await this.markDirty(manager, base, dirtyDays, receivedAt);
    return { stored, heartbeats, duplicate, days: [...dirtyDays] };
  }

  /** Rebuilds one stored session from its events — used when the server closes a session nobody ended. */
  async rebuildSession(sessionRowId: string, now: number): Promise<void> {
    const target = await this.dataSource.getRepository(PlaySession).findOne({
      where: { id: sessionRowId }, select: ['app_id', 'install_id'],
    });
    if (!target) return;
    const marked = await this.withInstall(target.app_id, target.install_id, async manager => {
      const session = await manager.findOne(PlaySession, { where: { id: sessionRowId } });
      if (!session) return null;
      const base = { account_id: session.account_id, app_id: session.app_id };
      const existing = await manager.find(PlayEventRow, {
        where: { app_id: session.app_id, session_id: session.session_id },
        select: ['event_id', 'source', 'seq', 'type', 'event_time', 'ms', 'act', 'data'],
      });
      if (existing.length < session.events) return null;
      const heartbeat: HeartbeatState | null = session.hb_seq >= 0 ? {
        seq: session.hb_seq, ms: session.hb_ms, act: session.hb_act, idle_ms: session.hb_idle_ms, bg_ms: session.hb_bg_ms,
        pause_ms: session.hb_pause_ms, state: session.hb_state, main: session.hb_main, place: session.hb_place, event_time: session.hb_event_time,
      } : null;
      const projected = projectSession({
        events: existing.map(row => ({ ...row, data: row.data as Record<string, any> | null })), heartbeat,
        lastSeenAt: session.last_seen_at, now, alias: await this.aliasOf(manager, session.app_id, now),
      });
      if (!projected) return null;
      const days = new Set<string>([session.local_day, projected.session.local_day]);
      // An owner override has already been applied to this session and may not be reset by the SDK field.
      Object.assign(session, projected.session, { internal: session.internal });
      await manager.save(session);
      await this.saveVisits(manager, base, session.session_id, session.install_id, projected.visits);
      await this.markDirty(manager, base, days, iso(now));
      return { base, days: [...days] };
    });
    if (marked) await this.markDirty(this.dataSource.manager, marked.base, marked.days, iso(now));
  }

  private async saveVisits(
    manager: EntityManager, base: { account_id: string; app_id: string }, sessionId: string, installId: string, visits: VisitProjection[],
  ): Promise<void> {
    const existing = await manager.find(PlaySectionVisit, { where: { app_id: base.app_id, session_id: sessionId } });
    const byVisit = new Map(existing.map(row => [row.visit, row]));
    // Only what changed is written: most visits of a session are finished and never change again. Changed rows
    // go one statement after the other — a bulk save would send its updates on this connection all at once.
    const fresh: PlaySectionVisit[] = [];
    for (const visit of visits) {
      const row = byVisit.get(visit.visit);
      if (!row) { fresh.push(manager.create(PlaySectionVisit, { ...base, session_id: sessionId, install_id: installId, ...visit })); continue; }
      if ((Object.keys(visit) as Array<keyof VisitProjection>).every(field => (row as any)[field] === visit[field])) continue;
      await manager.update(PlaySectionVisit, { id: row.id }, visit);
    }
    if (fresh.length > 0) await manager.save(fresh);
    const kept = new Set(visits.map(visit => visit.visit));
    const gone = existing.filter(row => !kept.has(row.visit));
    if (gone.length > 0) await manager.remove(gone);
  }

  /** The install row follows its sessions. Returns the days whose new-install count changed, for the rollup. */
  private async saveInstall(manager: EntityManager, app: PlayApp, installId: string, context: PlayIngestContext, previous: PlayInstall | null): Promise<string[]> {
    // Totals in the database and two single rows — never the whole history of an install in memory.
    const repo = manager.getRepository(PlaySession);
    const where = { app_id: app.id, install_id: installId };
    const totals = await repo.createQueryBuilder('s')
      .select('COUNT(*)', 'sessions').addSelect('COALESCE(SUM(s.active_ms), 0)', 'active_ms').addSelect('MAX(s.last_seen_at)', 'last_seen_at')
      .where('s.app_id = :appId AND s.install_id = :installId', { appId: app.id, installId })
      .getRawOne<{ sessions: string | number; active_ms: string | number; last_seen_at: string | null }>();
    const count = Number(totals?.sessions || 0);
    if (count === 0) return [];
    const first = (await repo.findOne({ where, select: ['session_id', 'started_at', 'local_day', 'has_start', 'version', 'channel'], order: { started_at: 'ASC', session_id: 'ASC' } }))!;
    const latest = await repo.findOne({
      where: { ...where, has_start: true }, select: ['os', 'arch', 'device', 'gpu_vendor', 'actor_kind', 'internal'], order: { started_at: 'DESC', session_id: 'DESC' },
    });
    const install = previous ?? manager.create(PlayInstall, { account_id: app.account_id, app_id: app.id, install_id: installId });
    const before = install.first_local_day;
    // The first day follows the install's first session — including a correction of that same session, whose
    // start time is only a guess until its start record arrives. Otherwise it only ever moves earlier: an older
    // session may still arrive from an offline spool, and sessions older than the detail retention are deleted
    // without making the install look newer.
    if (!install.first_seen_at || first.started_at < install.first_seen_at || install.first_session_id === first.session_id) {
      install.first_session_id = first.session_id;
      install.first_seen_at = first.started_at;
      install.first_local_day = first.local_day;
      install.first_version = first.has_start ? first.version : '';
      install.first_channel = first.has_start ? first.channel : '';
    }
    if (latest) {
      install.os = latest.os; install.arch = latest.arch; install.device = latest.device; install.gpu_vendor = latest.gpu_vendor;
      install.actor_kind = latest.actor_kind; install.internal = latest.internal;
    }
    install.sessions = count;
    install.active_ms_total = Number(totals?.active_ms || 0);
    const lastSeen = totals?.last_seen_at || '';
    install.last_seen_at = lastSeen > (install.last_seen_at || '') ? lastSeen : install.last_seen_at || '';
    if (app.store_country && context.country) install.country = context.country;
    if (!install.secret_hash) {
      // Set once: whoever learns an install id later cannot swap in a deletion secret of their own.
      const starts = await manager.find(PlayEventRow, { where: { app_id: app.id, install_id: installId, type: 'session_start' }, select: ['ms', 'event_time', 'data'], order: { event_time: 'ASC' }, take: 1 });
      const hash = (starts[0]?.data as any)?.secret_hash;
      if (typeof hash === 'string') install.secret_hash = hash;
    }
    await manager.save(install);
    // Both days when the first day moved: one loses a new install, the other gains it.
    return before === install.first_local_day ? [] : [before || '', install.first_local_day];
  }

  private async markDirty(manager: EntityManager, base: { account_id: string; app_id: string }, days: Iterable<string>, markedAt: string): Promise<void> {
    const rows = [...new Set(days)].filter(Boolean).map(local_day => ({ ...base, local_day, marked_at: markedAt }));
    if (rows.length > 0) await manager.createQueryBuilder().insert().into(PlayDirtyDay).values(rows).orIgnore().updateEntity(false).execute();
  }

  /** Catalog aliases of an app (old id → current id), cached briefly. */
  private async aliasOf(manager: EntityManager, appId: string, now: number): Promise<(id: string) => string> {
    let cached = aliasCache.get(appId);
    if (!cached || now - cached.at > 60_000) {
      const rows = await manager.find(PlaySection, { where: { app_id: appId, source: 'alias' }, select: ['section_id', 'alias_of'] });
      cached = { at: now, map: new Map(rows.filter(row => row.alias_of).map(row => [row.section_id, row.alias_of as string])) };
      aliasCache.set(appId, cached);
    }
    const map = cached.map;
    return (id: string) => map.get(id) ?? id;
  }

  /** Events this key has stored since UTC midnight (or since the server started, whichever is later). */
  private countToday(keyId: string, today: string): number {
    const counter = this.dayCounts.get(keyId);
    if (counter && counter.day === today) return counter.count;
    this.dayCounts.set(keyId, { day: today, count: 0 });
    return 0;
  }

  /** "Last received" stamps, written at most once a minute per app and once per five minutes per key. */
  private async touch(app: PlayApp, key: PlayIngestKey, now: number): Promise<void> {
    const at = iso(now);
    if (now - (this.touched.get(`app:${app.id}`) ?? 0) >= TOUCH_APP_MS) {
      this.touched.set(`app:${app.id}`, now);
      app.last_event_at = at;
      await this.dataSource.getRepository(PlayApp).update({ id: app.id }, { last_event_at: at });
    }
    if (now - (this.touched.get(`key:${key.id}`) ?? 0) >= TOUCH_KEY_MS) {
      this.touched.set(`key:${key.id}`, now);
      await this.dataSource.getRepository(PlayIngestKey).update({ id: key.id }, { last_used_at: at });
    }
  }
}
