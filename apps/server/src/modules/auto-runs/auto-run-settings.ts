import { DataSource, EntityManager } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { flushSqljs } from '../../db';
import { AutoRunSetting } from '../../entities/AutoRunSetting';
import {
  AUTO_DIGEST_HOUR_DEFAULT,
  AUTO_DIGEST_TIMEZONE_DEFAULT,
  AUTO_INTERVAL_DEFAULT_HOURS,
  AUTO_MIN_FREE_GB_DEFAULT,
} from '../../common/auto-run-options';

/** 계정의 자동 실행 설정 — 행이 없으면 기본값이다. */
export interface AutoSettings {
  paused: boolean;
  paused_at: Date | null;
  min_interval_hours: number;
  min_free_gb: number;
  /** null = 제한 없음. */
  max_per_host: number | null;
  digest_hour: number;
  digest_timezone: string;
  last_digest_at: Date | null;
  digest_blocked: string;
}

export function resolveAutoSettings(row: AutoRunSetting | null): AutoSettings {
  return {
    paused: !!row?.paused,
    paused_at: row?.paused_at ?? null,
    min_interval_hours: row?.min_interval_hours ?? AUTO_INTERVAL_DEFAULT_HOURS,
    min_free_gb: row?.min_free_gb ?? AUTO_MIN_FREE_GB_DEFAULT,
    max_per_host: row?.max_per_host ?? null,
    digest_hour: row?.digest_hour ?? AUTO_DIGEST_HOUR_DEFAULT,
    digest_timezone: row?.digest_timezone || AUTO_DIGEST_TIMEZONE_DEFAULT,
    last_digest_at: row?.last_digest_at ?? null,
    digest_blocked: row?.digest_blocked ?? '',
  };
}

export async function autoSettings(scope: DataSource | EntityManager, accountId: string): Promise<AutoSettings> {
  return resolveAutoSettings(await scope.getRepository(AutoRunSetting).findOne({ where: { account_id: accountId } }));
}

/** 바꾼 것만 적는다 — 행이 없으면 만든다. */
export async function updateAutoSettings(dataSource: DataSource, accountId: string, patch: QueryDeepPartialEntity<AutoRunSetting>): Promise<void> {
  const settings = dataSource.getRepository(AutoRunSetting);
  await settings.createQueryBuilder().insert().values({ account_id: accountId }).orIgnore().execute();
  await settings.update({ account_id: accountId }, patch);
  await flushSqljs(dataSource, true);
}
