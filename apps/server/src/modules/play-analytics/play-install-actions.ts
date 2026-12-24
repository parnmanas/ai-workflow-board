import { timingSafeEqual } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { PlayApp } from '../../entities/PlayApp';
import { PlayDeletion } from '../../entities/PlayDeletion';
import { PlayEvent } from '../../entities/PlayEvent';
import { PlayInstall } from '../../entities/PlayInstall';
import { PlaySectionVisit } from '../../entities/PlaySectionVisit';
import { PlaySession } from '../../entities/PlaySession';
import { hashPlayKey } from './play-keys';
import { PLAY_LIMITS } from './play-schema';

const PROOF_WAIT_MS = 24 * 60 * 60_000;

export type PlayInstallAction =
  | { kind: 'delete-sdk'; secret: string }
  | { kind: 'delete-owner' }
  | { kind: 'internal'; internal: boolean };

/** Scope the digest to one app. Identical ids in different games must neither match nor block one another. */
const deletionKey = (appId: string, install: string) => ({ app_id: appId, install_hash: hashPlayKey(appId + ':' + install) });

/** Called under the same transaction lock as deletion. Expire even if the daily cleanup has not run yet. */
export async function playInstallDeleted(manager: EntityManager, appId: string, install: string, now: number): Promise<boolean> {
  const record = await manager.findOne(PlayDeletion, { where: deletionKey(appId, install), select: ['deleted_at'] });
  return !!record && Date.parse(record.deleted_at) >= now - PLAY_LIMITS.pastWindowMs;
}

/** Runs inside the ingest transaction queue for this install. null for both an unknown id and a bad proof. */
export async function applyInstallAction(
  manager: EntityManager, app: PlayApp, install: string, action: PlayInstallAction, at: string,
): Promise<string[] | null | 'awaiting_start'> {
  const where = { app_id: app.id, account_id: app.account_id, install_id: install };
  const row = await manager.findOne(PlayInstall, { where, select: ['secret_hash', 'created_at'] });
  if (!row) return null;
  if (action.kind === 'internal') {
    const days = await manager.createQueryBuilder(PlaySession, 's').select('s.local_day', 'day').distinct(true)
      .where(where).getRawMany<{ day: string }>();
    await manager.update(PlayInstall, where, { internal: action.internal, internal_override: action.internal });
    await manager.update(PlaySession, where, { internal: action.internal });
    return days.map(({ day }) => day);
  }

  if (action.kind === 'delete-sdk') {
    // The game server's section may precede session_start. Both SDKs drop a deletion request on 404.
    // Bound retries by the original receipt time, even if later partial batches keep arriving.
    if (!row.secret_hash) return Date.parse(at) - row.created_at.getTime() < PROOF_WAIT_MS ? 'awaiting_start' : null;
    if (!/^[0-9a-f]{64}$/.test(row.secret_hash)
      || !timingSafeEqual(Buffer.from(row.secret_hash, 'hex'), Buffer.from(hashPlayKey(action.secret), 'hex'))) return null;
  }

  await manager.delete(PlayEvent, where);
  await manager.delete(PlaySectionVisit, where);
  await manager.delete(PlaySession, where);
  await manager.delete(PlayInstall, where);
  await manager.upsert(PlayDeletion, {
    ...deletionKey(app.id, install), account_id: app.account_id, deleted_at: at,
  }, ['app_id', 'install_hash']);
  // Anonymous, already computed daily statistics are retained. A later rebuild reads only surviving rows.
  return [];
}
