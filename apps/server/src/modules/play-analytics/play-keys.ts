import { createHash, randomBytes } from 'crypto';
import type { DataSource } from 'typeorm';
import { PlayApp } from '../../entities/PlayApp';
import { PlayIngestKey } from '../../entities/PlayIngestKey';

/**
 * Ingest keys (docs/play-analytics.md "키"). A key value is never stored: only its sha256 and a short prefix.
 * Lookups are cached by hash for a few seconds so a steady stream of batches — or of guesses — does not turn
 * into a database query per request.
 */
export const PLAY_KEY_PREFIX_LENGTH = 13;
const CACHE_MS = 30_000;
const CACHE_MAX = 20_000;

export const hashPlayKey = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** `pa_c_…` for a game build (write-only, not a secret), `pa_s_…` for a game server (secret). */
export function newPlayKey(kind: 'client' | 'server'): string {
  return `pa_${kind === 'server' ? 's' : 'c'}_${randomBytes(30).toString('base64url')}`;
}

interface Resolved { at: number; key: PlayIngestKey | null; app: PlayApp | null }
const cache = new Map<string, Resolved>();

export async function resolvePlayKey(dataSource: DataSource, value: string, now: number): Promise<{ key: PlayIngestKey | null; app: PlayApp | null }> {
  const hash = hashPlayKey(value);
  const hit = cache.get(hash);
  if (hit && now - hit.at < CACHE_MS) return hit;
  const key = await dataSource.getRepository(PlayIngestKey).findOneBy({ key_hash: hash });
  const app = key ? await dataSource.getRepository(PlayApp).findOneBy({ id: key.app_id }) : null;
  if (cache.size >= CACHE_MAX) cache.clear();
  const resolved = { at: now, key, app };
  cache.set(hash, resolved);
  return resolved;
}

/** Call after creating or revoking a key, or changing an app's settings. */
export function forgetPlayKeys(): void { cache.clear(); }
