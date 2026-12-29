import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { DataSource } from 'typeorm';
import { flushSqljs } from '../../db';
import { MemoLock } from '../../entities/MemoLock';
import { AuthService } from '../../services/auth.service';

/** Locked memos stay open this long after they were last used. */
export const MEMO_OPEN_MS = 10 * 60_000;
/** A forgotten password can be replaced this long after signing in to AWB. */
export const MEMO_RESET_MS = 10 * 60_000;
export const MEMO_PASSWORD_MIN = 4;
const PASSWORD_MAX = 64;
/** After this many wrong tries each further one doubles the wait: 1, 2, 4 … 60 minutes. */
const FREE_TRIES = 5;

export interface MemoLockState {
  /** A memo password exists. */
  set: boolean;
  /** Until when locked memos are open for this login; null = closed. */
  open_until: string | null;
  /** No try before this time. */
  retry_at: string | null;
  /** This login may set a new password without knowing the old one. */
  can_reset: boolean;
}

/**
 * The second password for locked memos (docs/memos.md). It opens them for the login that typed it, on this screen only: another
 * browser with the same account asks again. What is open is kept in memory, so a restart closes everything.
 */
@Injectable()
export class MemoLockService {
  private readonly open = new Map<string, { userId: string; until: number }>();

  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly auth: AuthService) {}

  async state(userId: string, token: string): Promise<MemoLockState> {
    const row = await this.ds.getRepository(MemoLock).findOneBy({ user_id: userId });
    const until = this.openUntil(token);
    return {
      set: !!row,
      open_until: until ? new Date(until).toISOString() : null,
      retry_at: row?.retry_at && Date.parse(row.retry_at) > Date.now() ? row.retry_at : null,
      can_reset: !!row && this.auth.signedInWithin(token, MEMO_RESET_MS),
    };
  }

  /** Refuses with 423 unless this login has opened locked memos; using them keeps them open. */
  require(token: string): void {
    if (!this.keep(token)) throw new HttpException('memo_locked', 423);
  }

  keep(token: string): boolean {
    if (!this.openUntil(token)) return false;
    this.open.get(keyOf(token))!.until = Date.now() + MEMO_OPEN_MS;
    return true;
  }

  close(token: string): void {
    this.open.delete(keyOf(token));
  }

  async unlock(userId: string, token: string, password: string): Promise<boolean> {
    if (!(await this.matches(userId, password))) return false;
    this.openFor(userId, token);
    return true;
  }

  /** `current` is needed once a password exists, unless the person has just signed in to AWB. */
  async setPassword(userId: string, token: string, password: string, current?: string): Promise<boolean> {
    if (password.length < MEMO_PASSWORD_MIN || password.length > PASSWORD_MAX) throw new HttpException('memo_password_length', 400);
    const rows = this.ds.getRepository(MemoLock);
    const row = await rows.findOneBy({ user_id: userId });
    if (row && !(current ? await this.matches(userId, current) : this.auth.signedInWithin(token, MEMO_RESET_MS))) return false;
    const fresh = { password_hash: await bcrypt.hash(password, 10), failures: 0, retry_at: null };
    if (row) await rows.update({ id: row.id }, fresh);
    else await rows.insert({ user_id: userId, ...fresh });
    await this.flush();
    // The other screens were opened with the old password.
    for (const [key, entry] of this.open) if (entry.userId === userId) this.open.delete(key);
    this.openFor(userId, token);
    return true;
  }

  private openUntil(token: string): number | null {
    const until = this.open.get(keyOf(token))?.until ?? 0;
    return until > Date.now() ? until : null;
  }

  private openFor(userId: string, token: string): void {
    const now = Date.now();
    for (const [key, entry] of this.open) if (entry.until <= now) this.open.delete(key);
    this.open.set(keyOf(token), { userId, until: now + MEMO_OPEN_MS });
  }

  /** One try at a time per user, counted before the answer is given. */
  private async matches(userId: string, password: string): Promise<boolean> {
    const right = await this.ds.transaction(async manager => {
      const row = await manager.findOne(MemoLock, {
        where: { user_id: userId },
        ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!row || (row.retry_at && Date.parse(row.retry_at) > Date.now())) return false;
      const ok = await bcrypt.compare(password, row.password_hash);
      const failures = ok ? 0 : row.failures + 1;
      const wait = failures >= FREE_TRIES ? Math.min(60, 2 ** (failures - FREE_TRIES)) * 60_000 : 0;
      await manager.update(MemoLock, { id: row.id }, { failures, retry_at: wait ? new Date(Date.now() + wait).toISOString() : null });
      return ok;
    });
    await this.flush();
    return right;
  }

  private async flush(): Promise<void> {
    if (this.ds.options.type === 'sqljs' && this.ds.options.location) await flushSqljs(this.ds, true);
  }
}

const keyOf = (token: string) => createHash('sha256').update(token).digest('hex');
